# 更新日志

本项目遵循 [Keep a Changelog](https://keepachangelog.com/zh-CN/1.1.0/) 与 [语义化版本](https://semver.org/lang/zh-CN/)。

### 修复与新增：world-map 参数契约加固 + 生态层接出（P2 / P1）

按 `docs/完整世界推演_能力盘点与方案_2026-12-13.md` 第 3 批推进。

**P2 参数契约**（`src/dispatch.ts`）：`world-map` 的参数直接决定网格大小与耗时，此前拼错的键（`mapWidht`）或嵌套结构（`worldMap`）被**静默忽略**——`ok=true` 但按默认值算，调用方以为生效。现在该分支加**白名单校验**：白名单外且非 `undefined` 的键明确抛 `unknown_argument`，拒绝提示点名参数；工具级全局键（`precision`/`displayPrecision`/`saveAs` 等）走独立豁免，合法调用不被误拒。守护 `test-v3/r209-world-map-param-contract.mjs`（13 项全绿）。

**P1 生态层**（`src/features/deduction/biome.ts`、`grid-climate.ts`、`ecosystem.ts`、`world-map.ts`）：`climate:true` 时，把逐格算出的温度/降水/海拔用 Whittaker 式分类做成**生物群落**（biome），并接上能量金字塔，让「生物群落」「承载力」这类生态问可算。此前逐格气候数据算完只留分区摘要就丢弃。

1. `biome.ts` 新建 16 种群落与标定 NPP（`classifyBiome` / `biomeNppKgC`），按温度×降水×海拔分类。
2. `grid-climate.ts` 逐格算 biome 并按纬度权重统计 `biomeShare`。
3. `ecosystem.ts` 抽出 `nppToCapacity`（NPP→承载力后半段）与 `ecosystemFromInsolation`（给能量直接算+判定），`ecosystemFromWorld` 复用同一套口径。
4. `world-map.ts` 气候摘要新增 biome / biomeShare / biomes（每群落 NPP 与最大承载人口）/ ecosystem；输入接 `starMass` / `orbitAU` / `albedo`，全球生态承载力随恒星与轨道位置单调变化。
5. `dispatch.ts` 白名单补 `starMass`/`orbitAU`/`albedo`，气候文本补生物群落与生态承载力行。

守护：`test-v3/r210-world-map-biome-ecosystem.mjs`（19 项全绿）；tsc / doccheck / preflight 全绿。

### 修复：§7.4 formula-web 量名噪音降噪 + §7.6 两条半修（v15）

按 `docs/剩余工作清单.md` §7.9 第 4 项推进。

**§7.4 量名噪音**（`src/features/formulas/web-context.ts`、`web.ts`）：公式网的连边此前**只按物理量粗组名相等**相连，数量/比率/金额/指数四个粗组各连出数万条边，默认输出里像 `momentum → fiscal_revenue.population` 这种量名不相干的占绝大多数，判别力很低。现改为**运行时判定强边**：上游公式 `output` 与下游参数 `quantity` 相等或互相包含（≥2 字）即为强边，强边优先排序、弱边在摘要里明确标注【粗组】；`value.web` **全量边不剪断**（既有消费与守护要求下游非空），只做降噪与标注。`web.ts` 同步修正「公式边只保留强边」的不实声明。

**§7.6 两条半修**：

1. `awareness.ts` 积分正则补 `integrate`——`integrate(...)` 此前无提示，现与 `integral(...)` 给出一致的入口提示。
2. `src/core/engine.ts` 从 `stats.ts` 导入 Abramowitz-Stegun 的 `erf`，以 BigNumber 可接受的方式注册——此前 `1/2*pi^(1/2)*erf(1)` 直接报 `syntax`（mathjs typed-function 对 BigNumber 签名不匹配），现可正常求值（≈0.7468241328）。
3. `src/tool.ts` 仅对 `derivation` 把未知参数提示从 notice 末尾小字**前置到 result 正文首行**——推演输出是长文本，参数写错时提示几乎看不见；其它 operation 保持原样，不破坏已有断言。

守护：`test-v3/r208-web-context-7-4-7-6.mjs`（28 项全绿）；tsc / doccheck / preflight / 全量测试全绿。
### 优化：world-map 改板块构造驱动地形 + 全链路性能改造（720×360 约 9~10 倍、体积 6.7 倍）

按 `docs/完整世界推演_能力盘点与方案_2026-12-13.md` 第 2 批实施：把纯噪声地形换成板块构造驱动（斐波那契球面种子 + 最近两板块 + 汇聚造山/离散裂谷），同时把整条生成链路的重复付成本压掉。

**算法改动**（`src/features/deduction/world-map.ts`）

1. **板块构造地形**：`plateCount`（默认 14，3–48）、`continentality`（默认 0.45，0.1–1）、`plateWarp`（默认 0.035，0–0.2）、`EDGE_WIDTH = 0.085`。边界法向取两板块中心连线归一化，相对运动在法向的投影 > 0 判汇聚（造山），< 0 判离散（裂谷）——山脉只抬汇聚侧，所以造山带像真实地质一样贴在边界一边，不是对称鼓包。
2. **海平面改 256 桶直方图分位**：原实现把 25.9 万个 `{h,w}` 对象全量 `sort`，实测 336 ms；改按 256 桶累计面积找分位桶、只对该桶内格精确排序，实测 0.67 ms（500 倍）。

**性能改动**（每处都有微基准依据，不是估算）

| 位置 | 原做法 | 改法 | 实测 |
| --- | --- | --- | --- |
| 低频噪声 | 逐格求两次 simplex | 1/4 分辨率 + 双线性插值 | 31.71 → 5.94 ms |
| 地形分类 | 每格分配 `[[1,0],[-1,0],...]` 数组做四邻 | Float32Array + 内联判断，就地写 `terrainCode` | 避免打包时 142 ms 的 `terrain.flat()` 字符串表 |
| 国家归属 | 二维数组 + 每格每种子算 `Math.cos` | `Int16Array` 扁平存储 + `cosLat` 按行预计算 | 71 + 35 ms → 数 ms |
| 国家计数 | 展开二维再数 | 直接扫 `Int16Array` | 16.03 → 2.27 ms |
| ASCII 采样 | `Set.has(xx + "," + yy)` 字符串拼接查询 | 三张 `Uint8Array` 标志位 | 52 万次拼接 → 数组下标 |
| 板块法向归一 | `Math.hypot` | 手写 `sqrt` | 6.68 → 0.71 ms |
| 陆地掩膜 | 无条件 `heights.map(...)` | 移进 `if (climate)` 块 | 默认 climate:false 省 6.47 ms |
| 三个网格输出 | 裸 base64（1.32 MB） | delta8 + gzip + base64 | 见下 |

**实测对照（干净单模块进程，预热后各 200 次取均值，同一台机器交替两轮）**

| 维度 | 基线 HEAD（v3.3.0） | 当前 | 倍数 |
| --- | --- | --- | --- |
| 720×360 不带 ASCII | 864.8 / 800.0 ms | 100.3 / 79.5 ms | **8.6~10.1 倍** |
| 720×360 带 ASCII（默认） | 894.0 / 796.7 ms | 87.8 / 88.6 ms | **9.0~10.2 倍** |
| value 体积（默认参数） | — | 229465 字节 | 见下 |
| value 体积（seed=7） | 1531386 字节 | 244224 字节 | **6.3 倍** |

**体积：达成 6.7 倍，但没到 10 倍（未达成，如实记录）**

默认参数下 value 从 **1531386 → 229465 字节（6.7 倍）**，距方案里写的 ≤200KB 还差 **20559 字节**（seed=7 时差 32040）。剩余缺口全部集中在两个**测试直接读的对外字段**上：

- `minerals`：1166~1535 条 `{x, y, kind, grade}` 对象数组，约 50~66 KB。二进制 + gzip 可压到 3752 字节，但 `r.minerals[0].kind`、`minerals.find(m => m.x === 10)` 这类读法要改成解码调用。
- `focusMaps`：10 张 ASCII 子图，约 48~59 KB。每张单独 gzip 可压到约 6 KB，但 `focus.ascii.split("\n").length` 这类读法要改。

不动契约的压缩上限实测只有 **7384 字节**（三张 packed 换更优编码），补不上缺口；而且 heights 换 gzip L5 + nations 换 L9 会多花约 25 ms，把 87.8 ms 推回约 110 ms，反而破 ≤100 ms 那条线。因此按作者拍板**如实说明，不改对外形状**。

**顺带修的测试断言**：`test-v3/r89-worldmap-astro.mjs` 原用固定坐标 `edits:[{x:100,y:50,nation:9}]` 验证「改国家归属改变国界段数」。该坐标在新地形里是海洋（`nations[50][100] === -1`），海洋格改归属不产生新边界——断言前提失效。改为先自找内陆格（右邻与下邻同属一国）再改归属，并补一条「能找到内陆格」的断言。

**验证**：world-map 六套（world-map 22、r89 21、r90-earth-maps 10、climate-grid 12、output-lossless 8、r74-stress 17）全绿；陆地占比 0.2900（断言 ±0.01）、山地占比 0.0220（断言 0<ratio<0.3）保持成立；三检全绿。

**未做的第 2 批子项**（方案里有、这轮没动）：2.2 板块运动 → 地震带/火山带/矿床成因（每格带 plateId 与边界类型）、2.3 侵蚀与沉积。这两项属新增能力，不是性能项，按 C17「每项改动对应 A50 四维度之一」留待广度/联动维度推进时再做。

### 修复：mathjs UMD 适配层丢配置，66 条含 `pi` 的公式全部算不了

**现象**：公式求值只要表达式含 `pi` 就报 `Cannot implicitly convert a number with >15 significant digits to BigNumber`。错误消息把责任推给参数值，但参数（如 `damping_ratio = 0.2`）只有 1 位有效数字。`tidal_period`、`overshoot_from_damping`、`circle_area`、`sphere_volume`、`pendulum_period` 等 **66 条公式（跨 26 个分类）** 全部不可用；而 `evaluate 2*pi` 完全正常 —— 两条通道用的不是同一个实例。全量测试 **16 套失败、26 项** 皆源于此。

**根因**：为提速启动把 `import('mathjs')` 换成 UMD 单文件 bundle 时，适配层写成 `create(all, config)`，而 `all` 被定义成 `undefined`，于是落到 `bundle.create(undefined, config)`。UMD bundle 把这种形态当成「没给 factories → 用默认配置」，**把 config 整个丢掉且不报任何错**。后果不是「精度低一点」：实例退回普通 double 模式，内置常数 `pi` / `e` 变回 JS number（`pi` = 3.141592653589793，16 位有效数字），而公式通道把参数包成 BigNumber 求值，两者相遇必然抛隐式转换失败。

**修法**：没有 factories 时走**单参形式** `bundle.create(config)`。实测对照（mathjs 15.2.0）：`create(undefined, cfg)` → `typeof pi === 'number'` ✗；`create(cfg)` → `pi.isBigNumber === true`、`String(pi)` 有 26 位有效数字 ✓。

**验证**：`pi` / `e` 恢复为 BigNumber；`tidal_period`、`overshoot_from_damping`（ζ=0.2 → 0.5258）、`kinetic_energy` 真实调用通过；`evaluate 2*pi`、`units 1 m to km` 不受影响。此前失败的 16 套逐个复跑全绿。守护 `test-v3/r204-mathjs-config.mjs`（12 项，同时断言根因层「pi 是 BigNumber」与用户可见层「含 pi 的公式能算」）。

**教训**：把「多参 API」包成适配层时，先确认**空参分支**是否真的透传 —— `undefined` 很容易被实现方当成「没传，用默认」。已记入踩坑表 9.19。

### 优化：检索与单位换算再提速（本批第五轮）

本轮又压掉三处「每次调用都重复付」的成本：

1. **零命中断据索引化**（`src/features/formulas/query.ts`）：原实现为每个分词遍历全库 1081 条公式、每条再拼一次 `[id, name, ...keys]` 做双向包含判断。改为建一次「全库小写串 + 集合」探针，正向 `blob.includes`、反向查集合。**等价性用 26891 个样本对拍旧实现，不一致 0 个**。
2. **id → 公式对照表缓存**（同文件）：原每次检索重建 `new Map(formulas.map(...))`，实测单次 216 μs —— 而整次检索才 1.3 ms。改为按公式数组作键的 `WeakMap` 缓存。
3. **单位名还原正则合并**（`src/core/engine.ts`）：原每次调用都复制、排序整张清洗名表，再为每个名字编译一条正则、跑一遍 replace（实测 **221 μs/次**，单位换算每次都走）。改为懒建一条 alternation 正则 + 只读对照表，建一次复用。

**实测（同脚本、同环境、交替三轮取中位）**：`evaluate 1+1` 1690~2711 μs → **150~157 μs**；`units 1 m to km` 169~239 μs → **132~157 μs**；`formulas 雷诺数` 570~897 μs → **369~415 μs**；单独测 `restoreSanitizedUnitNames` 221 μs → **0.7 μs**。

**验证**：全量 266 套 / 6935 项全绿；单位相关四套（core 52、numeric-align 64、tool-dispatch-numeric 33、r79-perf-units 6）与检索相关六套全部通过。

### 记录：启动耗时基线更正（旧数字是噪声）

此前记录的「启动 483 ms」是**噪声下的偶然低值**，不是稳定基线。用同一脚本、同一环境连续十轮实测（2026-12-13）：

| 版本 | 十轮毫秒 | 中位 | 启动后 RSS |
| --- | --- | --- | --- |
| 基线 HEAD（v3.3.0） | 5588 / 6990 / 5634 / 5603 / 6166 / 6699 / 7131 / 6498 / 7998 / 6351 | **约 6.4 s** | 174~178 MB |
| 当前（v3.3.1） | 1359 / 1121 / 1239 / 1414 / 1344 / 1803 / 1461 / 1350 / 998 / 1104 | **约 1.35 s** | 88~91 MB |

即启动约 4.8 倍、内存降约一半。**注意基线是 v3.3.0（922 条公式 / 78 个 help 节）**，当前是 v3.3.1（1081 条 / 81 节），数据量更大仍更快，结论偏保守。

## [3.3.1] — 2026-12-13

### 接线：gravity / calendar / astrotech / system 四个模块接出对外入口（第 1 批）

按 `docs/完整世界推演_能力盘点与方案_2026-12-13.md` 第 1 批执行。**调研阶段「这四个模块没有对外入口」的结论是静态扫描误判**：`astro.ts` 用 `await import(...)` 动态导入，`dispatch.ts` 的 24 个静态 deduction import 里看不到它们，而 14 个 action 分支其实早已写好并实测可用。真正的缺口是**声明**——AI 看 `tool.ts` 的 schema 只见到 4 个 action，等于没有入口。

**接线与声明（`src/tool.ts` / `src/features/deduction/astro.ts`）**

1. `tool.ts` 的 `astro` 描述从 4 个 action 补成 14 个全清单（rise-set / sun / moon / position / orbit / binary / system / gravity / relativity / calendar / calendar-convert / world-calendar / tech / solar-validation），并列出每个 action 的关键字段名。改前 AI 只知 `sun|rise-set|moon|position`，改后可直接按 schema 调用。
2. `world-calendar` 分支删掉硬编码 `moonPeriodDays: 27.32`——那是地球的**恒星月**，而 `moonPeriodDays` 的口径是**朔望月**，混用会让一年算成 11.37 个月。改为把 `moonSemiMajorAu` / `moonPeriodDays` / `planetMassEarth` 透传给 `deriveCalendar`，由它自己区分口径。

**历法口径修正（`src/features/deduction/calendar.ts`）**

`rotationHours` 一直是**恒星日**（地球 23.9344696），但老实现直接拿它当本地日去除年长，地球一年因此算成 366.25 天（真实 365.2422），差 0.25%。

- 新增 `solarDayFromSidereal(siderealDayHours, orbitDays)`：`T_solar = T_sidereal / (1 − T_sidereal/24/Y)`。地球 23.9344696 → 24.0000 小时；类火星（24.62 h / 686.98 d）→ 24.6568 小时。
- 新增 `synodicMonthFromSidereal` 与 `siderealMonthFromSynodic` 一对反解：`S = T·Y/(Y−T)`、`T = S·Y/(S+Y)`。
- `deriveCalendar` 与 `convertCalendarDate` 统一改太阳日口径。类火星一年 **668.68 本地日**（旧值 669.6 是错的）、木星式（9.9 h / 5.2 AU）**10498.34 本地日**。
- **保持既有契约**：`lunarMonthDays` 仍是「输入周期原样」；恒星月与朔望月拆成新字段 `siderealMonthDays` / `synodicMonthDays`，`monthsPerYear` 与 `calendarType` 按朔望月判（历法的「月」是月相周期）。
- 新增 `moonPeriodIsSidereal` 标志：`moonPeriodDays` 按朔望月理解、`moonSemiMajorAu` 走开普勒得恒星月，两者不再混用（混用会把默认地球算成 32.13 天 / 11.37 个月）。

**观测科技（`src/features/deduction/astrotech.ts`）**

`pendulum` 分支的 `precision` 参数声明了却没接线，且硬编码「1 mm」，误差还差 1000 倍（`lengthMm / 1000 / length` 里长度单位没对齐）。改为：秒摆长度由 `g` 算出（0.9936 m），摆长精度 `precision`（mm）真正参与，日误差 `86400 × 0.5 × (precision/1000) / length`。1 mm → **43.48 秒/天**、10 mm → 434.78（线性，双点验证接线真的生效）。

**验收（`test-v3/r205-deduction-wiring.mjs`，59 项）**

| 项 | 结果 |
| --- | --- |
| 相对论（太阳质量） | 史瓦西 2953.3394 m、光子球 4430.0091 m、ISCO 8860.0181 m、dτ/dt 0.70711、红移 z 0.41421 |
| 地球历法（双路径同值） | `world-calendar` 与 `calendar` 的 yearDays delta=0 = 365.2422；小数 5.81 h（365 天 5 小时 49 分）；4 年一闰；恒星月 27.32 / 朔望月 29.53 / 12.37 月每年 |
| 六条精度链 | 望远镜 100 mm → 1.384 角秒；六分仪 1′ → 1.852 km；航海钟 0.5 s/天 → 0.2319 km/天；钟摆 1 mm → 43.48 s/天；圭表 15 mm → 1 天；历法漂移 0.0078 天 → 128.21 年差 1 天 |
| 三行星系统 | 希尔球 0.01000 / 0.35507 / 0.43364 AU，周期 1.000 / 11.852 / 29.277 年，稳定不报警；间距 0.005 AU 与越界卫星正确报警，0.03 AU 不误报 |

**连带更新的既有套件**（口径变了，断言跟着改，不是放宽）：`world-calendar.mjs`（365.3→365.2、366.25→365.2422、4331.1→4331.0）、`calendar-logistics.mjs`（火星第 700 天 31→32、年 670→669）、`moon-calendar.mjs`（27.46→27.38 恒星月）。`calendar.mjs` 与 `deduction-world.mjs` 无需改动即全绿。
### 修复：help「求值 evaluate」节承诺的四类写法实测全部失败

逐条实测 help evaluate 节 29 条示例时发现，文档写「都能直接写」的写法**五种全挂**，另有两处输出与提示词不符。四类缺陷都是插件自己引入的，裸 mathjs 基线对照可证。

**A 教材写法（`2**10` / `π` / `2 × 3` / `6 ÷ 2` / `ln(10)`）**：修前分别报 `syntax`、`unknown_symbol`（π/×/÷）、「没有名为 ln 的函数」。根因是 mathjs 原生没有 `ln`（它的 `log` 就是自然对数），也不认教材写法；而 `detector.ts` 的中文符号正则早已把 `×÷（）` 当算式分隔符，于是「分诊认得出、真算却失败」。修法：`engine.ts` 新增 `registerMathAliases` 注册 `ln → log` 别名；`evaluate.ts` 新增 `normalizeMathSymbols` 在入口做纯字符替换（`**`→`^` 须先于 `*`、`π`→`pi`、`×`→`*`、`÷`→`/`、全角括号→半角），替换后在 notice 里说明改了哪些。

**B `variables` 带单位字符串**：`variables:{V:"10 m/s"}` 修前报 `Cannot convert "10 m/s" to a number` —— mathjs 把 scope 里的字符串当「待转数字的字符串」。修法：`coerceScopeToBigNumber` 加 string 分支，只对含数字的字符串尝试 `engine.evaluate`，解析成 Unit 就写回；描述文字原样保留（不让一句说明拖垮整批）。

**C ★ 显式 `to` 的目标单位被输出层静默改写（最严重，属口径错误）**：`5 cm to inch` → `0.05 m`（差 39 倍）、`1 里 to km` → `500 m`（差 1000 倍）、`1 MJ/day to kW` → `11.57407407 W`、`1 hectare to acre` → `10000 m^2`、`1 N to lbf` → `1 N`。裸 mathjs 全对，说明是插件的 `rebalanceUnitPrefix` / `normalizeDisplayedUnit` 把用户点名的单位换回了「常用档」。`5 cm to in` 曾经正确只因 `in` 恰在白名单里 —— 同一件事两种结果，比一直错更难发现。修法：判据改成「表达式里有没有 `to`」（认后缀式/函数式/`.to("...")` 点式），命中就把 `keepUnit` 一路传下去；**`formatScalar` 与 `toJsonValue` 两条输出路径必须同时传**，否则会出现「result 显示 1.968 inch、value 显示 0.05 m」的自相矛盾。

**D `Math.min(3,5)` 的提示词**：help 写「会提示『去掉 Math. 前缀』」，实际 hint 只说「先给它赋值」，用户照做会困惑。修法：未定义符号分支加前缀判别（`/^Math\b/`，`Mathematics` 这类变量名不误判），命中就换成专用提示。

**文档与实测对齐**：help evaluate 节的【常见语法】补上「入口会做符号替换、ln 与 log 同义、单位与纯数字不能直接相加」；【单位换写】补三条实测锚点（`5 cm to inch → 1.96850394 inch`、`1 里 to km → 0.5 km`、`1 MJ/day to kW → 0.01157407 kW`）。

**踩坑表**：新增 9.8（提示词说不会被改写、实际被改写）、9.9（mathjs 没有 ln）、9.10（variables 带单位字符串）、9.11（错误提示只有「先给它赋值」）四条。

**守护**：`test-v3/r197-evaluate-promises.mjs`（30 项，成对断言）；`test-v3/tool-dispatch-numeric.mjs` 原有断言全绿。

**验证**：build、doccheck（209 文件 / 1441 导出 / 30.6% 注释 / 0 缺注释）、preflight（8 项）全过；r197 30/0。

### 修复：`displayPrecision` 高位输出被 IEEE double 噪声污染

**现象**：`displayPrecision` 调大后，输出不是精确的高位小数，而是 double 的二进制尾巴 —— `1/3` 给 `0.333333333333333314829616256247`、`pi` 给 `3.141592653589793116`、`sqrt(2)` 给 `1.4142135623730951454746219`、`0.1+0.2` 给 `0.2999999999999999889`。

**根因**：引擎本身是对的（`createEngine().evaluate('1/3')` 返回 64 位 Decimal），但 `formatScalar` 的小数分支最后一步把 BigNumber `Number()` 转回 double 再 `toFixed` —— 转换那一刻精度就丢了。

**修法**：新增 `roundDecimalText`（纯字符串十进制四舍五入），BigNumber 分支先用它的 `toString()` 原文按 `displayPrecision` 截断，只有拿不到原文时才回落旧的 `trimDecimal`。四种边界都保持原语义：`displayPrecision:0` 仍只留整数、极小数仍走科学计数、精确值不补零假装精确（`10/4` 仍写 `2.5`）、`0.999` 两位仍进位成 `1`。

**验证**：`1/3` 30 位、`pi` 20 位、`sqrt(2)` 20 位、`e` 20 位、`sin(1)` 20 位、`0.1+0.2` → `0.3` 全部精确；默认 8 位与低位精度不变。

### 修复：`dist` 的 `normalinv` / `quantile` 是「文档有、实现没有」的空承诺

**现象**：help 统计节写着 `normalinv  x=分位数 → 给出对应的值（正态反查）` 与 `quantile  x=分位数 → 给出分位数值`，`docs/功能详解.md` 也把两者列进 dist 的分布名，但调用报「不支持的分布」。

**这是能力退化不是新需求**：v2 的 `src/index.ts` 里两个分支都在（`case 'normalinv'` 调 `normalInv(x)`、`case 'quantile'` 从 expression 求值取数组再算），v3 迁移时整段丢掉，而文档一直没跟着改。

**修法**：
- `normalinv`：`x` 当左尾概率，返回 `z` 与 `μ+σ·z`；`params:[μ,σ]` 可省（省即标准正态）。参数上限单独放行到 2 个 —— 沿用「必需参数个数」的固定校验会把 `params:[10,2]` 当成多余参数拒掉。`p=0/1` 对应无穷远，显式拒绝而不是返回 `Infinity`（JSON 表示不了，看着像算错）。
- `quantile`：**口径与 v2 不同** —— v3 的 dist 入口只收 `distribution/params/x`，v2 那种从 expression 取数组的路走不通，改用 `data` 传数据。插值口径与 `stats` 的分位数一致（线性插值，R type 7），保证两个入口的 Q1/Q3 对得上。传 `params` 时报 `unknown_argument` 而不是静默忽略。

**锚点**：`{dist, normalinv, x:0.975}` → `z=1.959964`；与 `{dist, normal, params:[0,1], x:1.95996398}` 的 CDF=0.975 互验成立；`{dist, quantile, x:0.9, data:[1..10]}` → 9.1，与 `stats` 的 Q1=3.25 / Q3=7.75 同口径。

**守护**：`test-v3/r197-evaluate-promises.mjs` 扩到 51 项（新增 R31–R51，含成对断言：放行有效调用 + 拒绝 `p=0` / `σ≤0` / 缺 data / `x∉[0,1]` / 多传 params）。

### 修复：旧套件 `test/run.mjs` 的 8 项失败是断言读错通道（不是产品缺陷）

**现象**：`npm test` 报 8 项失败，看着像大数精度坏了。

**实况**：`value` 通道里的数完全正确（`10^20+5` 就是 `100000000000000000005`、`50!` 65 位一位不差），错的是断言读 `text` —— 渲染文本按设计带千分位与量级标注（`100,000,000,000,000,000,005 (~10²⁰)（约 1.000e+12 亿）`），那是给人读的。另有一项 `1/3` 的 30 位断言把参数写成了 `precision`（引擎精度，固定 64 位）而不是 `displayPrecision`（显示位数）。

**修法**：断言改读 `r.value.value` 数据通道；`precision:30` 改 `displayPrecision:30`。改后 `test/run.mjs` 66/66 全过（正是 `run-all-tests.mjs` 里登记的期望值）。

### 文档与生成物对齐：LIMITS.md 按实测重写 + 守护 r198

**现象**：LIMITS.md 从 2026-10-25 起就停在 v2 的能力表上，里面写着「侧栏工作区面板 支持」「后端 API 路由 支持 12 个端点」「factorial ≤100000」「矩阵边长 200（MAX_MATRIX_SIZE=200）」。而 v3 早就删了客户端，源码里 MAX_MATRIX_SIZE / MAX_INPUT_LENGTH 两个常量**根本不存在**。生成脚本 test/limits.mjs 第一行写的是 mod.runMathTool(a)，而 v3 重构后 lib/index.js 只导出 apply / name / inject / mathExecuteTool —— 脚本**每次运行必抛 TypeError**，没人发现，因为它没挂在任何测试清单上。

**根因**：生成脚本调用的是重构后已被删除的导出，静默崩溃等于文档静默停更；而文档里的上限数字是照抄常量名写的，常量不存在或已不生效时，数字就是错的。

**修法**：test/limits.mjs 改走 mathExecuteTool.execute(args, {})（异步，所有 exec( 补 await）；**逐条实测**后按实测值重写八段，不抄旧文案。关键实测锚点：

- **大数**：factorial(170) ✓（≈7.26e306），factorial(171) 起全报 non_finite；10^400 报 non_finite。根因是 unwrapNumeric（src/features/numeric/evaluate.ts:169-207）把 BigNumber 文本折成 double 再被 evaluate.ts:871-879 拦掉 —— **10^400 报 non_finite 被 test-v3/numeric-boundary.mjs:86 明确守护，属既有行为，本轮不改产品行为**，只把口径写清。
- **规模上限**：500×500 trace 可算（723ms）；表达式是两条限制叠加——≤10000 字符 **且** ≤2000 运算符（4001 字符报「约 4000 个运算符，超过 2000 个的解析上限」，20001 字符报「表达式超过 10000 字符上限」）；precision 传 1/256/257 返回位数相同，上下界未强制。
- **安全防护**：process / constructor / import 注入被拦截；createUnit('smoot','1.702 m') **未拦截**且**污染同进程后续调用**（之后 1 smoot to m → 1.702 m）；内置单位不可覆盖。
- **多项式求根**：findRoots 只返回实根（Math.abs(v.im)<1e-9 ? v.re : null），旧档案写「含复数」是错的；0 根时 value=[] 但 ok=true。
- **世界观推演**：constants 实为 43 个量 / 23 个基础旋钮 / 5 个无量纲（旧文案「14 个派生量」错）；impact 需 traceTarget；feasibility 11 条约束。
- **UI**：lib/client.js 不存在、清单无 client 字段、src/ 无 /api/ 路由 → 「侧栏工作区面板」「后端 API 路由」改标**已移除**。

**同步**：README.md:477 的引用从「78 条，46 项支持 / 19 项不支持」改为「84 条，34 条支持 / 20 条不支持；其余为「部分」「未核」「已移除」」。

**守护**：新增 test-v3/r198-generated-docs.mjs（24 项断言）：生成脚本不许读 lib/ 构建产物、不许调已删除的 runMathTool；FORMULAS.md 的条数与 src/data/formulas.json 一致且不自称旧快照；LIMITS.md 不把已移除能力写成「支持」；README 引 LIMITS 的条数与表格行数一致。

**踩坑表**：新增 9.14（生成脚本调已删除导出、文档停更六个月才发现）、9.15（BigNumber 可精确表示的大整数被 double 上限误判 non_finite）、9.16（源码里没有的常量别在文档里抄当上限，要实测边界）。

### 修复：第7批第一产业（畜牧 + 食品）3 处百分数口径缺陷

**现象**：`dressing_percentage`、`egg_production_rate`、`product_yield` 三条公式的 `unit` 写「%」，但 `expr` 没有乘 100 —— 输出是 0.75 / 10 / 0.75（小数），而 `desc` 锚点写的是 72~78% / 90~96% / 72~78%，**相差 100 倍**。

**根因**：写公式时先定了 `unit` 的「%」口径，却忘了在 `expr` 里乘 100，与「先定口径再写 expr」的坑表条目直接冲突。

**修法**：三处 `expr` 改为 `(x / y) * 100`；三处 `unit` 改标明确口径 —— `dressing_percentage` / `product_yield` 改 `%（0.72 表示 72%）`、`egg_production_rate` 改 `%（0.90 表示 90%；蛋鸡高峰 0.90~0.96）`。

**验证**：`dressing_percentage`（75/100）→ 75、`egg_production_rate`（95/100）→ 95、`product_yield`（75/100）→ 75，均与 `desc` 锚点吻合。

**同步**：help.json 的 d-primary 节标题从「林业/渔业/采掘 22 条」扩展为「林业/渔业/采掘/畜牧/食品 38 条」，正文新增畜牧 9 条与食品 7 条两段。

**守护**：新增 `test-v3/r199-formula-primary-g7.mjs`（60 项断言）：16 条存在性与结构、3 处 % 口径（expr 含 `* 100` + unit 明写）、16 条数值锚点逐一对账、help 节标题与正文同步。


### 修复：第8批第二产业（纺织 + 造纸 + 轻工）4 处百分数口径缺陷

**现象**：`dye_uptake` / `pulp_yield` / `leather_yield` / `furniture_material_utilization` 的 `unit` 写「%」但 `expr` 未乘 100，输出 0.75 / 0.47 / 0.6 / 0.8，与 `desc` 锚点（75% / 47% / 60% / 80%）差 100 倍。

**根因**：与第7批同类——定百分数口径时忘在 `expr` 里乘 100，`unit` 只写了「%」未标小数口径。

**修法**：四处 `expr` 改为 `(x / y) * 100`；`unit` 改标明确口径——`dye_uptake` 改 `%（0.75 表示 75%）`、`pulp_yield` 改 `%（0.47 表示 47%）`、`leather_yield` 改 `%（0.60 表示 60%；按面积计的得革率）`、`furniture_material_utilization` 改 `%（0.80 表示 80%；另可按体积算）`。

**验证**：`dye_uptake`（100/25）→ 75、`pulp_yield`（47/100）→ 47、`leather_yield`（30/50）→ 60、`furniture_material_utilization`（80/100）→ 80，均与 `desc` 锚点吻合。

**同步**：help.json 新增 d-secondary 节「第二产业（纺织/造纸/轻工 16 条）」，正文分纺织 7 条、造纸 6 条、轻工 3 条三段；help 节数 79 → 80，awareness.ts 与 SKILL.md 的写死节数同步为 80。

**守护**：新增 `test-v3/r200-formula-secondary-g8.mjs`（117 项断言）：16 条存在性与结构、4 处 % 口径（expr 含 `* 100` + unit 明写）、16 条数值锚点逐一对账、help d-secondary 节同步、写死数字同步。

### 修复：help 新增节必须补齐字段集（d-secondary 缺字段致 helpQuery 搜索报 internal）

第 8 批在 help.json 插入 d-secondary 节时只写了 `key/title/body` 三个字段，而邻近节（d-primary / d-chemeng）都带 `tier/weight/short/summary/aliases`。help 的 helpQuery 搜索对缺失字段取 `.toLowerCase()`，命中 undefined 即抛 `internal: Cannot read properties of undefined (reading 'toLowerCase')`，导致 r62-declaration 16 项、r62-doc-consistency 1 项、tool-dispatch-rest 1 项失败。

修法：给 d-secondary 补齐 tier="core" / weight=10 / short="第二产业" / summary / aliases，字段集与邻近节一致。

验证：r62-declaration 27/0、r62-doc-consistency 109/0、tool-dispatch-rest 30/0 全绿；r200 新增「d-secondary 字段完整」断言防回归。


### 修复：第9批第二产业（建筑+机械+电子）rebar_ratio 百分数口径缺陷

第 9 批在核对建筑 8 条公式时发现 `rebar_ratio`（配筋率）的 `unit` 写「比率（%）」但 `expr` 未乘 100，输出 0.012（小数），与 desc 锚点「1.2%」差 100 倍。
根因：定 % 口径时忘在 expr 里乘 100，与第 7 批 dressing_percentage / egg_production_rate / product_yield 同类。
修法：`expr` 改为 `(rebar_area / section_area) * 100`，`unit` 改标明确口径「%（0.012 表示 1.2%）」。
验证：真实 node 直调 lib/index.js 实测 rebar_ratio 1200/100000 → 1.2（%）；24 条锚点全部对账通过。
help 同步：d-secondary 节从「纺织/造纸/轻工 16 条」扩为「纺织/造纸/轻工/建筑/机械/电子 40 条」，新增建筑 8 条 / 机械 9 条 / 电子 7 条三段。
守护：r201 57 项断言（结构 / % 口径 / 24 条锚点 / help 同步）全绿。

### 修复：第10批电力（能源转换与电网统计）3 处口径缺陷

第 10 批核对电力 8 条公式（power/gen 7 条 + engineering/thermal 1 条）时发现 3 处口径缺陷：
- **transmission_loss**：`unit` 写「比率（%；我国平均约 5~6%）」但 `expr` 未乘 100，输出 0.055 差 100 倍。修：`expr` 改 `((supply_energy - sales_energy) / supply_energy) * 100`，`unit` 改「%（0.055 表示 5.5%；我国平均约 5~6%）」。
- **grid_peak_valley**：同样 `unit` 写「比率（%）」但 `expr` 未乘 100。修：`expr` 改 `((maximum_load - minimum_load) / maximum_load) * 100`，`unit` 改「%（0.35 表示 35%；我国多数省份 30~40%）」。
- **rankine_efficiency**：参数 desc 把 `h_out_condenser` 误定义成「冷凝器出口焓（低压饱和水约 2e5）」，代入示例值算出 1.003（恒大于 1）。修：改「透平出口焓（排汽焓 J/kg；如 3MPa 饱和汽膨胀到 0.005MPa 约 1.886e6，不是冷凝器出口的饱和水）」；`h_pump_out` 改「锅炉给水焓（泵出口 J/kg；≈ 冷凝水焓 + 泵功，如 3MPa 机组约 1.41e5）」。

验证：真实 node 直调 lib/index.js 实测 transmission_loss 5.5、grid_peak_valley 30、rankine_efficiency 0.3444778；8 条锚点全对。
help 同步：新增 d-power 节「电力（能源转换与电网统计 8 条）」，字段集齐全（第8批踩过字段不全的坑），help 节数 80 → 81，awareness.ts / SKILL.md / r194 / r200 写死数字同步 81。
守护：r202 38 项断言（结构 / % 口径 / rankine 参数 desc / 8 条锚点 / help 同步 / 计数同步）全绿。
### 修复：README 写死 help 节数随第10批同步（断言漂移）

第 10 批新增 d-power 节、help 节数 80 → 81 后，README.md 第 3 行仍写「69 个 operation / 80 个 help 节」，导致读 README 断言节数的 r175-money-inflation 与 r181-trade-transport 各 1 项失败。
修：README 节数 80 → 81，命中 1 次后替换；重跑 r175（72/0）、r181（51/0）全绿。属第 10 批收口后的断言漂移，非产品缺陷。
### 修复：自设单位注册不得污染标准单位（含复合单位符号）

安全评估发现最高风险项：`unit_custom add` 的自设单位注册可顶掉标准单位，盲区在含斜杠的复合单位符号。

- **现象**：`unit_custom add display:"m/s" factor:2` 被放行，注册名 `uMs`；归一阶段把输入 `1 m/s` 改写成 `1 uMs`，`1 m/s to km/h` 从基线 **3.6** 变 **7.2**（被自定义单位顶掉，差 2 倍 = factor）。
- **根因**：`normalizeCustomUnits` 把每个自设单位的 display 名原样替换成注册名；`collectExisting` 的标准名集合取 `math.Unit.UNITS` 的键，而该表**不含复合单位**（m/s、kg/m3、J/kg）。`validateCustomUnit` 的「纯英文短名」正则不拦含斜杠的符号，「显示名撞标准名」守卫也因 Unit.UNITS 无复合单位而漏判 → 放行；`registerCustomUnit` 用 `{ override: true }` 无条件覆盖。
- **修法**：①`validateCustomUnit` 新增第 5 参 `isStandardUnit`，用 `math.Unit.parse` 动态判定显示名是否可解析成标准单位符号，是则硬拒（错误信息点名「标准单位符号」）；②`registerCustomUnit` 在 createUnit 前用 `Unit.parse` 探测注册名，是标准单位符号则拒绝（纵深防御）。
- **验证**：`add display:"m/s" factor:2` 被拒，复测 `1 m/s to km/h` 仍 3.6；纯字母标准符号 kg/cm 仍被拒；中文名「维尔」与普通英文名 myspeed 正常注册不误伤。
- **守护**：r203 14 项断言（基线 / 六类标准符号拒绝 / 拒绝后不污染 / check 干跑 / 放行 / 覆盖自己回归）全绿。

**回归修复**：首版把注册名探测写成「`Unit.parse` 能解析即标准单位符号」，但覆盖自己时注册名已注册进 mathjs，`Unit.parse` 会解析成功，导致 r152 的「改 factor 覆盖自己」被误拒（r152 由 41/4 变 45/0 前先出现 4 项失败）。修法：注册名探测排除 `u` 前缀——自设注册名由 `toRegistryName` 保证一律以 `u` 开头，标准单位符号不以 `u` 前缀，故「非 `u` 前缀、且能被 `Unit.parse` 解析」才是标准单位符号。r203 补「覆盖自己」回归断言。
## [3.3.0] — 2026-12-07

### 收尾：反馈 P3/P6/P7 收口 + B1 内核能力对账 + 文档同步

- **P3 公式报错指引**：`formula` 传错 id 时，报错 hint 现附「相近公式：id（name）」候选（Levenshtein 编辑距离，阈值 max(2, 长度/3)，最多 3 条），不再只给「用 formulas query 查」的泛指引。
- **P7 balance 别名**：`balance` 操作接受 `items` 作为等价别名（`runBalance(args['balance'] ?? args['items'])`），并把 `items` 登记进 PARAMETER_SPEC，避免「认不出来的参数被忽略」的误导性 notice。
- **P6 不复现**：derivation:pipeline 与 derivation:dead 实测均正常，按「不复现不改码」原则仅记录。
- **B1 内核能力对账**：74 个内核能力逐条核对 desc/params 与实现，CAPABILITIES 与 HANDLERS 键集合完全一致、无悬空；41 条 params 差异经读源码确认均为提取器盲区/嵌套子对象/有意设计（econometrics.x 系 r124 断言的兼容别名，刻意不入官方 params），无真缺陷。报告见 docs/B1内核能力对账报告_2026-12-06.md。
- **守护**：test-v3/r190-formula-balance-guards.mjs（6 项成对断言：P3-1/2/3、P7-1/2/3）。
- **文档**：docs/剩余工作清单.md 基线更新（公式 922 / 模型链 19 / help 78 / 内核 74 / operation 66），B1/C5/D1 行状态收口。
- **验证**：r190 6/0；三检通过；全量 252 套 / 6414 项全绿（失败 0）。

### 新增：人口年龄结构与环境库兹涅茨配方（4 条公式 + 2 条链 + 2 个配方）

补缺口清单 #5（人口整合年表）与 #8（资源/污染转折年），并入应用层配方。

**A1 人口年龄结构**：新增 `population_age_structure`（劳动年龄占比 = working/(young+working+old)，与 dependency_ratio 反口径互补）、`population_structure_next`（下一期劳动年龄人口 = working×survival_working + young×maturation，递推核心）。

**模型链**：新增 `population-age-structure`（劳动占比 → 劳动人口递推 → 劳动力 → 人口增长）。

**A2 环境库兹涅茨拐点**：新增 `kuznets_turning_income`（EKC 倒 U 拐点收入 = a/(2b)）、`turning_year`（拐点年 = (a/(2b)−income0)/income_growth）。

**模型链**：新增 `environment-kuznets`（拐点收入 → 拐点年）。

**help 配方**：新增 `recipe-population`（动态递推 + 多期人口表，含 recurrence 三段模板）、`recipe-environment-kuznets`（含 pipeline 照抄模板）。

**计数同步**：公式库 918→922、模型链 17→19、help 节数 15→17。

**守护**：test-v3/r188-population-kuznets.mjs（10 项：A1/A2 各放行 2 + 拒绝 1 + 静态 2，含手算锚点、分母为 0 / income_growth 为 0 拒绝、链与配方存在）。

**验证**：r188 10/0；build、doccheck、preflight 通过；全量测试见 test-v3/test-report.json。

### 优化：运行日志四通道诊断落盘（阶段一）

- **缺口**：四通道日志各自散落——`run-log.ts` 落盘运行日志，但 `index.ts` 的下载提醒、`client.ts` 的内核 stderr、`runtime.ts`/`engine.ts` 的诊断只走 `console`（内核 stderr 甚至被显式丢弃），关掉日志后 `warn`/`error` 仍往控制台刷，形成「半关」状态；一行坏 JSON 会让整份日志读不出来。
- **开关统一（D1）**：`DSH_MATH_CALC_LOG=off` **全关**（含 `warn`/`error`，零开销）；`debug` 开 `debug` 档（**D3**：折叠原 `DSH_MATH_DEBUG`，源码中不再有该环境变量的代码引用）；缺省 `info`。
- **诊断通道（新增 `writeDiagLog`）**：`index.ts` 的 `injectionLog`、`client.ts` 的内核 stderr、`runtime.ts` 的 `log()`、`engine.ts` 的诊断判断全部经 `writeDiagLog` 落进同一 `run.log.jsonl`，每行带 `source`/`level`/`message`。
- **内核 stderr 环形缓冲**：`client.ts` 用 200 行环形缓冲存完整行（`kernelStderrTail()` 取尾部），退出时冲刷半行；仅在 stderr 的 `data` 回调（后台异步路径）执行，不进同步调用返回路径。
- **P0 修复**：`entryFromResult` 序列化前删除 `workspaceVariables`（隐私，P0-1）；`readRecentRunLogs` 逐行 `try/catch` 跳过坏行（P0-7）；`runLogDirectory()` 归一化注释澄清（P0-4 为误报，只改注释）；轮转阈值 `size: '2M'`（rotating-file-stream 单位大写）。
- **守护**：test-v3/r183-logging-guards.mjs（32 项：off 全关、级别展开与 pino 过滤、环形缓冲、四通道接线、脱敏、坏行跳过、DSH_MATH_DEBUG 折叠）。
- **文档同步**：docs/运行日志.md 补「诊断日志与开关」章节。
- **验证**：r183 32/0；build、doccheck（204 文件 / 1406 导出 / 30.1% / 四类缺失 0）、preflight 八项通过。
### 新增：管理幅度与供应链瓶颈配方（4 条公式 + 1 条推演链 + 2 个 help 配方）

补缺口清单 #9（管理幅度量化上限）与 #10（供应链瓶颈）。

**A3 管理幅度**：`span_of_control`（层级深度 = log N / log s）已存在，复用不重复造；新增 `supervision_load`（监督负载 = direct_reports / max_span，倍数口径，1=满载、>1 超载），与 span_of_control 互补（一个算层级深度、一个算某层是否超载），两条 desc 互相点名。

**A4 供应链瓶颈**：新增 `bottleneck_capacity`（串联工序取最小产能，min(process_1, process_2, process_3)；公式通道无数组参数先例，用显式三工序标量）、`bottleneck_share`（瓶颈产能占链产能总和的比重，0~1）、`ramp_up_time`（达产时间 = -log(1-target_factor)/rate，是 capacity_factor 的反解，单位「期」）。

**模型链**：新增 `supply-chain`（3 步：bottleneck_capacity → bottleneck_share → ramp_up_time，0 悬空）。

**help 配方**：新增 `recipe-management`（管理幅度与监督负载，含 pipeline 骨架与跨步取数规则）、`recipe-supply-chain`（供应链瓶颈，含可照抄 workflow 骨架）。

**计数同步**：公式库 914→918（README ×3、SKILL ×2、setup-kernel ×1、help ×3）、help 节数 74→76（README/SKILL/awareness.ts）。

**守护**：test-v3/r182-management-supply.mjs（35 项：4 条公式存在与字段、手算锚点、成对缺参、pipeline 端到端、模型链 0 悬空、help 配方、span_of_control 复用与互相点名）。

**验证**：r182 35/0、r62 105/0、skill-sync 39/0、r73 5/0、formulas-static 15/0、model-chains 12/0、r148 24/0；doccheck、preflight 通过；全量 **244 套 / 6320 项全绿（失败 0）· v3.2.2**（generatedAt 2026-12-04T17:03:04.793Z）。


### 新增：贸易与运输配方（6 条公式 + 1 条推演链 + 1 个 help 配方）

- **缺口**：`docs/固化边界与缺口清单.md` #7「贸易与运输成本仍缺，仅 `gravity_trade` 一条」。盘点实测：贸易/运输只有 `gravity_trade`（social/economics）与 `transport_cost`（power/trade）两条，贸易经济侧（比较优势/贸易条件/关税损失/依存度）与运输成本占比、在途资金成本全空。
- **R10 选型**：查 npm/GitHub/领域标准——`imedkrisna/gravity`（R 教学）、`@aic-international/tariff-engine`、USITC GME、UNESCAP《The gravity model of international trade: a user guide》、World Bank《Estimating Road Freight Transport Costs…》均为**计量估计/回归工具**，不是单点公式计算；本场景是「给定参数算一个数」，几十行算术自研，不引库。
- **6 条公式**（econ/trade，layer=derived，confidence=exact，公式库 908→914）：`opportunity_cost` 机会成本 = aX/aY（比较优势基础）；`terms_of_trade` 贸易条件 = 出口价格指数/进口价格指数（须同基期）；`tariff_deadweight_loss` 关税无谓损失 = 0.5·t·p·(M₀−M₁)（局部均衡哈伯格三角，只算效率损失）；`trade_openness` 贸易依存度 = (出口+进口)/GDP；`transport_cost_share` 运输成本占比 = 运费/货值（与 `transport_cost` 串联）；`shipping_delay_cost` 在途资金成本 = 货值×年资金成本率×在途天数/365。
- **模型链** `trade-transport`（15→16，6 步 0 悬空）：机会成本 → 贸易条件 → 关税损失 → 依存度 → 运输成本占比 → 在途成本。
- **help 配方** `recipe-trade`（73→74 节，body 1671 字符）：五节 + 可照抄 `workflow` 骨架 + 「formula 步只认 value.result」提醒。
- **守护** `test-v3/r181-trade-transport.mjs`（51 项）：6 公式存在 + 6 条手算锚点 + 缺参不猜 + 比较优势方向成对 + DWL 倒置为负 + pipeline（transport_cost→share=0.2、warnings 空）+ 链 6 步 0 悬空 + help 配方 + 条数动态比对。
- **文档同步**：908→914（README ×3、SKILL ×2、setup-kernel ×1、help ×3）、help 节数 73→74（README/SKILL/awareness.ts）。
- **验证**：r181 51/0；r62 103/0、skill-sync 39/0、r73 5/0、formulas-static 15/0、model-chains 12/0、r148 24/0、r174 51/0、r175 72/0、r176 50/0、r178 89/0；doccheck 204 文件 / 1402 导出 / 30.1% / 四类缺失 0；preflight 八项通过。
- **全量**：**243 套 / 6283 项全绿（失败 0）· v3.2.2**（generatedAt 2026-12-03T19:02:24.504Z）。

### 优化：技能结构守护补内核能力数（E4）+ 索引刷新挂进 pre-commit（E5）

- **缺口**：`test-v3/r180-skill-structure.mjs` 原先只校验 operation / help / 公式 / 推演链四数，内核能力数（`kernel/localmath_kernel.py` 的 74 个能力）未纳入；`npm run gen:skill-ref` 一直是手动跑，改了 operation / 公式 / help 却忘重生成时，`reference/*.md` 会静默过期。
- **E4（能力数收敛）**：r180 新增 `kernelCapCount()`——括号匹配取出 `CAPABILITIES = { … }` 整块，再按「4 空格缩进的顶层键 + 冒号 + 左大括号」统计得 74（与 python `len(CAPABILITIES)` 一致）。`analyze` 增「N 个(内核)能力」与实测比对；新增两条断言（可解析且 > 0、SKILL 写的 74 = 实测 74）与一条成对坏样本（把 74 改成 999 能被抓）。r180 13 → 16 项。
- **E5（索引 freshness 进钩子）**：`.git-hooks/pre-commit` 在 typecheck / doccheck / preflight 之后新增「技能索引 freshness」段——先 `npm run build`（`lib/` 被 `.gitignore` 忽略，不污染提交），再 `npm run gen:skill-ref`，最后 `git diff --quiet -- skills/world-deduction/reference`；若有 diff 则打印「索引已过期，已重新生成，请 git add … 后重新提交」并 exit 1（fail-closed，不自动改 index，避免把未暂存的 src 差异混进提交）。末尾提示改「四项通过」。
- **验证**：r180 16/0；`gen:skill-ref` 连续两次 md5 一致、reference 无 diff；skill-sync 39/0；doccheck（四类缺失 0）/ preflight 八项通过。
- **全量**：242 套 / 6231 项全绿（失败 0）· v3.2.2（generatedAt 2026-12-03T18:38:57.024Z，r180 16/0）。
### 优化：技能文件拆分为 SKILL.md + reference/（14991 → 10651 字符）

- **问题**：`skills/world-deduction/SKILL.md` 已到 14991/15000 字符硬上限（余 9），几乎是「加不进新功能」；实测分节占用里「能力速查」9101 字符（61%），其中 topology 2474、manage 2862 共 5336（占该节 59%），多为低频细节。
- **拆分**：照 `reference/kernel-capabilities.md` 的「SKILL 留入口 + reference 放细节」样板，把 topology / manage 两节整段外移到 `reference/topology-ops.md`、`reference/manage-ops.md`，SKILL 换成两段带真实 operation 名的入口；SKILL 14991 → 10651 字符（余 4349）。
- **自动生成索引**：新增 `scripts/gen-skill-reference.mjs`（`npm run gen:skill-ref`），从 `lib/index.js` 的 operation enum + `src/data/{formulas,help}.json` 生成 `reference/operations.md`（全部 operation）、`help-index.md`（各 help 节的 key 与摘要）、`formulas-index.md`（公式按分类条数）；幂等（连续两次 md5 一致），SKILL 加「技能自带索引（自动生成，勿手改）」段引用它们。
- **守护**：新增 `test-v3/r180-skill-structure.mjs`（13 项）：SKILL < 15000、每个引用 reference 存在且非空、每个 reference 被 SKILL 引用、operation/help/公式/推演链四数动态一致（不写死）、reference 与 SKILL 内无「不存在的 operation」（排除内核能力/错误码/`math_execute`），并带三条成对坏样本断言（写错 operation 数 / 引用悬空 / 夹带假 operation 都能被抓）。
- **文档**：`docs/技能文件编辑设计.md` 记录现状实测、E1–E5 可验收条目、不做清单、数据支撑 10 项与采集方案、计划崩点与推进顺序。
- **验证**：r180 13/0、skill-sync 39/0、r62 102/0、r148 24/0；build / doccheck / preflight 八项通过。

### 优化：性能 P1（输入规模闸 / 大矩阵双精度求逆 / decomp hosvd 别名）

- **三处热点核查**：`_kriging_variogram` 已用 `pdist`+`triu_indices` 向量化、bootstrap 已用 `rng.integers(size=(draws,n))` 矩阵抽样、`cap_cox` 已用 `cumsum` 前缀和替代风险集内层循环——无需再改（P1 调研结论基于旧版本）。
- **输入规模闸（只警告不阻断）**：`src/dispatch.ts` 新增并导出 `kernelScaleNotice(capability, args)`，在 kernel 结果 `.then` 里并入 `notice`。阈值：linalg 矩阵阶数 > 500、fft 序列长度 > 2^20、kriging 样本点 > 2000、mcmc 采样规模 max(particles,draws,chains) > 1e6；到阈值提示可能耗时数十秒、超过约 30 秒触发客户端超时、可降采样/分块，正常规模不打扰。
- **大矩阵双精度**：`src/features/numeric/linalg.ts` 新增 `floatEngine`（mathjs number 模式，约 15 位）；`matrixProfile` 行/列超过符号阈值 `SYMBOLIC_DET_LIMIT`(8) 时求逆改走双精度并 `notice`；`solveLinearSystem` n>8 时 rank/lusolve 同改并 `notice`。≤8 阶仍走 algebrite 精确/符号路径。
- **decomp hosvd**：内核早有 `"hosvd": _decomp_tucker` 分支（与 tucker 同实现），仅把错误提示的可用列表补上 `hosvd`；r179 断言 hosvd 与 tucker 结果一致。
- **守护**：新增 `test-v3/r179-perf-guards.mjs`（18 项）：规模闸四分支成对断言、linalg 501 阶端到端提示且 det=1、12 阶求逆走双精度且值正确、8 阶无精度提示、hosvd 与 tucker 等价、内核提示列出 hosvd。
- **验证**：r179 18/0、r173 19/0、r169 9/0、r111 31/0；doccheck 通过、preflight 八项通过。全量 **241 套 / 6215 项全绿（失败 0）· v3.2.2**（generatedAt 2026-12-03T17:21:47.652Z）。


### 新增：三个应用层配方（风险与保险 / 人口经济耦合 / 投入产出，14 条公式 + 3 条推演链 + 3 个 help 配方）

- **缺口**：保险类公式库零条（actuarial 只在 Python 内核）；人口只有结构指标、没有「结构→经济」折算；投入产出只有 leontief_inverse 一条、算不出乘数与增加值率。
- **14 条公式**（formulas 894 → 908）：保险 social/insurance 6 条（expected_loss / gross_premium / loss_ratio / expense_ratio / combined_ratio / solvency_margin）；人口 social/demography 4 条（support_ratio / labor_force_participation / demographic_dividend / per_capita_output_from_labor）；投入产出 econ/io 4 条（direct_input_coefficient / output_multiplier_simple / total_requirement_coefficient / value_added_share）。
- **3 条推演链**（model-chains 12 → 15）：insurance-risk（5 步）、demographic-economy（4 步）、io-multiplier（4 步），0 悬空。
- **3 个 help 配方**（help 70 → 73 节）：recipe-insurance / recipe-demography / recipe-io，均含可直接照抄的 pipeline workflow 骨架与「跨步只认 value.result」说明。
- **口径**：全部输出比例/倍数（0.6 表示 60%，不是百分数）；support_ratio 是 dependency_ratio 的倒数口径；多部门完全消耗要走 operation:"matrix" 的 value.inverse。
- **守护** test-v3/r178-app-recipes.mjs（89 项）：14 公式存在/desc/unit、14 条手算锚点、缺参不猜成对、三条 pipeline 端到端且 warnings 空、三条链 0 悬空、三个 help 配方含 workflow/value.result、条数下限 908/73。
- **文档计数**：README / SKILL / setup-kernel / help 内写死条数 894 → 908，help 节数 70 → 73。
- **守护补充** test-v3/r177-kernel-ops.mjs（36 项）：为 16 个内核能力 / 30 个此前未显式守护的 op 补手算锚点与缺参成对断言（linalg svd/norm、stats ttest_ind/pearsonr/spearmanr/norm_ppf、number_theory divisors/nextprime、special bessely/erfc/gamma/digamma、combinatorics factorial/stirling1/partition、nonparam kstest、sysid arx、fuzzy alpha_cut、survival weibull、ml logreg、actuarial reserve、crypto rsa、signalproc lowpass/moving_average、transform ilaplace/ifourier、wavelet mexh/dog、plot surface）。
- **验证**：r178 89/0、r177 36/0、r62 102/0、skill-sync 39/0、formulas-static 15/0、model-chains 12/0、r73 5/0、r148 24/0、r171 37/0、r172 16/0、r174 51/0、r175 72/0、r176 50/0；全量 **240 套 / 6197 项全绿（失败 0）· v3.2.2**（generatedAt 2026-12-03T16:58:52.794Z）。


### 新增：财政与税收配方（6 条公式 + 1 条推演链 + 1 个 help 配方）

**缺口**：缺口清单 #6「有 fiscal_* 公式，没有演算」——给定税率与支出，算不出「赤字率多少、负债率多高、偿债率紧不紧、按当前增速几年能平衡」。库里 `fiscal_balance` / `primary_balance` / `fiscal_sustainability` 都是单点，没有把「税率 → 收入 → 赤字 → 债务 → 平衡年」串成一条链。

**新增 6 条公式**（888 → 894）：

- `balanced_budget_tax_rate`（power/fiscal）：`expenditure / tax_base`，收支平衡所需征税率；`tax_base` = 人口 × 人均产出，与 `fiscal_revenue` 的 `tax_rate` 同为小数口径（0.12 = 12%）。
- `fiscal_gap_ratio`（power/fiscal）：`(expenditure - revenue) / gdp`，赤字率（占 GDP，负为盈余）。
- `debt_to_gdp`（power/fiscal）：`debt / gdp`，负债率（倍，0.8 = 80%）。
- `debt_service_ratio`（power/fiscal）：`interest_payment / revenue`，偿债率（>0.3 紧绷、>0.5 借新还息，经验参考）。
- `years_to_balance`（power/fiscal）：`log(expenditure / revenue) / log((1 + revenue_growth) / (1 + expenditure_growth))`，平衡年；只在收入增速 > 支出增速时有正解，增速倒挂给出负值表示「按当前增速永远不平衡」。
- `deficit_monetization_share`（power/fiscal）：`seigniorage_revenue / deficit`，赤字里靠印钞弥补的比例（0~1），可接 `recipe-money` 算印钞补赤字的通胀后果。

**新增模型链 `fiscal-balance-path`**（11 → 12 条）：财政收入 → 收支余额 → 赤字率 → 负债率 → 偿债率 → 平衡年，6 步、0 悬空。

**新增 help 配方 `recipe-fiscal-balance`**（69 → 70 节）：三处口径易错（`tax_rate` 与 `balanced_budget_tax_rate` 同为小数、`fiscal_gap_ratio`/`debt_to_gdp` 不是百分点、`years_to_balance` 的正解条件）、六条公式、可直接照抄的 `workflow` 骨架、接货币链算印钞补赤字、世界观读法（前工业偿债率长期 >0.3、税率上限受 `agrarian_surplus_rate` 约束）。

**守护** `test-v3/r176-fiscal-balance.mjs`（50 项）：6 条公式存在性与手算锚点（0.1 / 1/60 / 0.8 / 0.18 / 0.6 / 18.50548832 与增速倒挂的负值）、缺参不猜、pipeline 五步端到端、百分数直连小数参数告警、模型链 6 步 0 悬空与 backtrace 命中、help 配方文案与条数/节数动态比对。

**验证**：r176 50/0、r175 72/0（条数断言改为动态比对）、r174 51/0、r62 99/0、skill-sync 39/0、formulas-static 15/0、model-chains 12/0、r148 24/0、r171 37/0、r172 16/0；`npm run build` / `doccheck`（204 文件，四类缺失 0）/ `preflight`（八项）全部通过；文档条数 888→894、节数 69→70 已同步 README / SKILL / setup-kernel / help。全量 **238 套 / 6068 项全绿（失败 0）· v3.2.2**（generatedAt 2026-12-03T16:09:47.335Z）。
### 新增：货币与通胀配方（6 条公式 + 1 条推演链 + 1 个 help 配方）

**缺口**：库里有 `inflation_from_money_growth`（货币增速差 → 百分数通胀）与 `purchasing_power`（通胀 → 购买力），但缺「物价指数怎么算」「指数变化怎么变通胀率」，也没有 Cagan 货币需求与铸币税上限，更没有一条链把「物价 → 通胀 → 实际余额 → 铸币税」串起来。

**新增 6 条公式**（882 → 888）：

- `price_index_laspeyres`（econ/finance）：`current_basket_cost / base_basket_cost * base_index`，拉氏物价指数；基期默认 100（基期取 1 则得倍数）。
- `inflation_rate_from_index`（econ/finance）：`(index_current / index_previous - 1) * 100`，输出**百分数**（12 表示 12%）。
- `real_money_balance`（econ/macro）：`money_supply / price_level`，即 M/P；`price_level` 用指数刻度时先除 100。
- `cagan_money_demand`（econ/macro）：`scale * exp(-alpha * expected_inflation)`，Cagan 货币需求；`expected_inflation` 用**小数**，`alpha` 默认 4（2~8，越大表示民众越不信任本币）。
- `seigniorage_max_inflation`（econ/macro）：`100 / alpha`，铸币税最大化的通胀率（百分数）；超过它印钞收益反而下降。
- `money_velocity`（econ/macro）：`price_level * real_output / money_supply`，即 V = PY/M。

**新增模型链 `money-inflation`**（10 → 11 条）：物价指数 → 通胀率 → 实际余额 → Cagan 需求 → 铸币税上限，5 步、0 悬空。

**新增 help 配方 `recipe-money`**（68 → 69 节）：两种基期口径（100 得点数 / 1 得倍数）、V=PY/M 与 M·V 对齐、Cagan 的 α 是信任度、`100/α` 的读法、可直接照抄的 `workflow` 骨架、世界观读法（超通胀下实际余额收缩的速度）。

**口径联动**：`src/dispatch.ts` 的 `PERCENT_OUTPUT_FORMULAS` 由 7 条扩到 9 条（新增 `inflation_rate_from_index`、`seigniorage_max_inflation`）——这两条输出百分数，接到要小数的参数（`purchasing_power` / `real_interest_rate` 的 `inflation`、`cagan_money_demand` 的 `expected_inflation`）时，pipeline 会写 `value.warnings` 点名「差 100 倍」，但**不自动除 100**（口径由调用方定，R12）。

**守护** `test-v3/r175-money-inflation.mjs`（72 项）：6 条公式存在性与手算锚点（120 / 1.2 / 10 / 5 / 500 / exp(-2)=0.135335 / 25 / 12.5 / 1）、缺参不猜、pipeline 错例恰 1 条警告且点名上游公式、对例 161.505582890 无警告（先除 100）、模型链 5 步 0 悬空与 backtrace 命中、recipe-money 文案、条数 888 与节数 69 的四处同步、`output` 长度 1–14 字。

**文档同步**：README / `skills/world-deduction/SKILL.md` / `scripts/setup-kernel.mjs` / help 里写死的公式条数 882 → 888；help 节数 68 → 69（含 `src/awareness.ts` 与 README 的「68 个 help 节」）。

**守护同步**：`r174-class-distribution` 的两条写死条数（882）改为下限与动态比对（`>= 882`、`includes(String(formulas.length))`）。

**验证**：r175 72/0、r174 51/0、r62 98/0、skill-sync 39/0、r73 5/0、formulas-static 15/0、model-chains 12/0、r148 24/0、r171 37/0、r172 16/0、doccheck（204 文件 / 1401 导出 / 30.1%）、preflight 八项通过；全量 237 套 / 6017 项全绿（失败 0）· v3.2.2，test-v3/test-report.json generatedAt 2026-12-03T14:50:23.126Z。

### 新增：阶级分配配方（6 条公式 + 1 条推演链 + 1 个 help 配方）

**缺口**：`palma_ratio` 要 `top10_share` / `bottom40_share`，库里没有任何公式能算这两个份额；也没有「阶级之间怎么分」的公式（分成租佃、劳动份额、剩余提取）；更没有一条链把「阶级结构 → 收入分布 → 帕尔马 → 提取压力」串起来。

**新增 6 条公式**（876 → 882）：

- `class_income_share`（social/inequality）：`class_count * income_per_capita / total_income`；几个阶级各调一次，份额相加应 = 1。
- `class_income_gap`（social/inequality）：`elite_income_per_capita / peasant_income_per_capita`，单位「倍」；前工业 5~20 倍、工业化初期 10~30 倍。
- `sharecropping_tenant`（econ/micro）：`harvest * tenant_share - tenant_cost`，佃农净得；地主所得 = 收成 × (1 − 分成)。
- `labor_share`（econ/macro）：`1 - capital_elasticity`，柯布-道格拉斯下的劳动份额。
- `agrarian_surplus_rate`（econ/agrarian）：`(total_output - subsistence_need) / total_output`，可提取剩余的结构上限（前工业 0.1~0.3）。
- `elite_consumption_share`（econ/agrarian）：`elite_count * elite_consumption_per_capita / total_output`；超过剩余率时缺口只能压到生产者口粮（→ `subsistence_pressure` 升）。

**新增模型链 `class-distribution`**（9 → 10 条）：份额 → `palma_ratio` → 剩余率 → 精英消费占比 → 阶级收入差距，5 步、0 悬空。

**新增 help 配方 `recipe-class`**（67 → 68 节）：份额口径必须同口径、`gini` 传阶级人均会低估而 `palma_ratio` 按人口分位切、可直接照抄的 `workflow` 骨架、提取与稳定五条公式、读数注意。

**守护** `test-v3/r174-class-distribution.mjs`（51 项）：6 条公式存在性与手算锚点（0.5 / 100 倍 / 400 / 0.65 / 0.79866 / 0.31460）、P1 端到端（四阶级份额 → 帕尔马 **2.8645833333333335**）、帕尔马不替调用方换口径（46.14 对 0.16107 得 286.46）、P2 提取链、模型链 0 悬空、help 配方与写死条数一致。

**文档同步**：README / `skills/world-deduction/SKILL.md` / `scripts/setup-kernel.mjs` / help 里写死的公式条数 876 → 882，help 节数 67 → 68（含 `src/awareness.ts` 与 README 的 66 → 68）。

**守护同步**：`r148-orchestration` 的 help 节数由写死 67 改为动态读 `help.json` 条数；`model-chains` 的「9 条」改为「≥9 条」；`agrarian_surplus_rate` 的 `output` 由 16 字缩为「可提取剩余占比（0~1）」（r73 要求 1–14 字）。

**验证**：r174 51/0、r148 24/0、model-chains 12/0、r73 5/0、r62 97/0、skill-sync 39/0、doccheck（204 文件 / 1401 导出 / 30.1%）、preflight 八项通过；全量 236 套 / 5944 项全绿。

### 修：内置内核补 networkx、解释器优先级改为显式优先（runtime 1.0.1）

**两个缺陷**：

1. 内置 runtime 的依赖清单漏了 **networkx**——内核 `_graph_planarity` 里 `import networkx`，装了内置内核的用户调 `graph_alg` 的 `planarity` 会报 `No module named networkx`；`setup-kernel` 自检也只探 numpy/scipy/sympy 三包，把这种情况报成「依赖齐全」。
2. `resolveKernelLaunch` 把内置 runtime 排在 `LOCALMATH_PYTHON` 前面，显式指定的解释器被静默忽略（r123「能覆盖解释器」断言因此失效）。

**改动**：

- runtime 升 1.0.1：`localmath-kernel-win-x64-1.0.1.tar.gz`，**67,552,945 字节**，sha256 `19feab8dbc274da62c3b0fca66b40b9c752ba1ba83037bc36fa88931e551168e`；补 networkx 3.7（删 `tests/` 与 `__pycache__`，4.6 MB）。比 1.0.0 多 4.09 MB。
- `resolveKernelLaunch` 改为 **LOCALMATH_PYTHON > 内置 > 系统 python**——显式设置必须生效，内置只做兜底。
- `scripts/pack-kernel-runtime.mjs` 打包清单、`src/features/kernel/runtime-manifest.ts` 的 `packages`、`scripts/setup-kernel.mjs` 自检探测三处同步为四项。
- 守护调整：r123 断言改「四个包」；r135 转移矩阵行和偏差由 `=== 0` 放宽为 `< 1e-12`（浮点累加）；r112/r146 随显式优先与 networkx 转绿。
- 文档：README、`docs/内置内核分发.md`（包列表/体积/tag/优先级）、AGENTS.md 踩坑表两行。

**验证**：r112 11/0、r123 19/0、r135 63/0、r146 66/0、r170 26/0。


### 修：应用层开工前的五处口径硬伤（默认值谎报 / 百分数差 100 倍 / 悬空链 / 矩阵出口 / 求逆精度）

应用层评估（产品经理 + 计划建筑师 + 代码考古）指出：经济类 139 条公式「入库 ≠ 可用」，最贵的问题不是缺功能，是**接线处的口径**。本轮把可复现的五处全部修掉，每处配回归。

- **默认值谎报**：只传 `population` 调 `fiscal_revenue`，返回的 `appliedOverrides` 却是 `["population","output_per_capita","tax_rate"]`，参数表三行全带 `*`（`*` 表示「本次调用覆盖了默认值」）——把公式默认值算成了调用方覆盖，违反「不猜」。
  - 改法：`evaluateFormula` 增加可选第 6 参 `provided: ReadonlySet<string>`，只有显式传入的键才计入 `appliedOverrides` 与星号；`compileFormula` 把用户实参集合传进去，`evaluateFormulaBatch` 与系统链的语义不变。
  - 实测：只传 `population` → `appliedOverrides: ["population"]`、仅该行带星、结果 600000000。
- **百分数口径差 100 倍**：`inflation_from_money_growth` 输出 12（百分数），串进 `purchasing_power` 的 `inflation`（要小数 0.12）→ 100 元十年购买力算成 `7.25e-9`，`ok=true`、无任何提示。
  - 数据层：6 条百分数公式的 `unit` 统一声明「%（12 表示 12%，不是 0.12）」并在 `desc` 前置口径说明；4 条小数公式声明「输出为小数」；`dependency_ratio`（0.5）与 `old_age_dependency_ratio`（50）在两条 `desc` 里互相点名「差 100 倍」。
  - 真 bug：`okun_law` 的 `expr` 是 `-k*(g-p)`（得 0.005），`unit` 却写「百分点」→ 读成 0.5 个百分点，**差 100 倍**；已改为 `* 100`。
  - 执行层：`runPipelineSpec` 检查「上游百分数 → 下游小数参数」，命中时在 `value.warnings` 与结果文本里给警告；**只警告、不自动除 100**（自动换算等于替调用方猜口径）。
- **模型链引用不存在的公式 6 处**：`model-chains.json` 里 `tax_revenue` / `land_capacity` / `capacity_factor` / `learning_curve` / `transport_cost` / `ration_per_soldier` 在公式库里都不存在，`backtrace` 命中链时直接返回调用清单，要等执行到那一步才报错。
  - 2 处改指向已有公式（`land_capacity` → `grain_yield_total`、`tax_revenue` → `fiscal_revenue`），4 处补新公式（产能爬坡、学习曲线、运输成本、人均口粮），公式库 872 → 876 条。
  - `backtrace` 现校验链上每个公式 id，缺失时写入 `modelChain.missingFormulas` 并在 `notes` 里以 `⚠` 开头提示；渲染层把 `⚠` 行一并输出。当前 0 悬空。
- **`leontief_inverse` 的矩阵出口**：全库唯一返回矩阵的公式，而公式通道只回标量，报错只说「请用 operation:matrix」，没人说得清矩阵从哪来。
  - 报错 `hint` 与公式 `desc` 都改为可直接照抄的写法：`{operation:"matrix", matrix:[[1-A11,-A12],[-A21,1-A22]]}`，逆矩阵在返回的 `value.inverse`；并注明 `evaluate` 通道不能求逆（会报 `non_finite`）。
- **`algebrite` 求逆截断浮点**：`inv` 输出 `1.282051...` 带省略号，剥掉后只剩 7 位有效数字且无提示。现改为含省略号时走 mathjs 全精度，整数/有理仍走符号精确。
- **help 补 formula→formula 模板**：`recipe` 条目此前只有 world→derivation 的例子；新增 pipeline 两段串联示例，并写明「取上游数值只认 `value.result`」（`{{s1.value}}` 给的是整个结果对象、`{{s1.result}}` 是渲染文本，两者当参数传会分别报「需要数字」「单位串解析失败」）。

**回归**：`test-v3/r171-formula-scale.mjs`（37 项，百分数/小数口径、`okun_law` 100 倍、同族互点名、默认值星号）、`test-v3/r172-pipeline-scale.mjs`（16 项，跨步警告成对断言、悬空链校验、静态扫 0 悬空）、`test-v3/r173-formula-channel.mjs`（19 项，矩阵出口、整数逆精确、help 模板可执行）。

**文档**：新增 `docs/公式参数口径规则.md`（什么单位能进参数、`dimension` 只管 SI 七基量、货币/人数/比率用纯数字、pipeline 人工核口径的检查清单）；`AGENTS.md` 踩坑表加四行。


### 新增：内置 Python 内核（Windows x64，首次启用自动下载）

此前要用 sympy/numpy/scipy 的高阶能力（符号积分、解微分方程、大规模线代、FFT 等），用户须自备 Python + 三个科学计算库。现改为**插件首次启用时后台自动下载一份精简 runtime**，无需手工配环境。

- 形态：CPython 3.12.10 embed + sympy 1.14 / numpy 2.5.5 / scipy 1.18.1；压缩包约 60.5 MB，解压约 165 MB；仅 win-x64。
- 来源：本仓库 GitHub Releases（`kernel-runtime-v1.0.0`），带 ghproxy 镜像回退；sha256 + 字节数双校验，先解到 staging 再原子替换。
- 目录：`%LOCALAPPDATA%\dsh-math-calculator\kernel-runtime\v1.0.0-win-x64\`（`DSH_MATH_CALC_RUNTIME_DIR` 可覆盖）。
- 开关：`DSH_MATH_CALC_AUTO_FETCH=0` 关闭自动下载；`LOCALMATH_PYTHON` 指定解释器（优先级：LOCALMATH_PYTHON > 内置 > 系统 python；1.0.1 起显式设置压过内置）。
- 提醒（硬要求）：下载开始 / 成功 / 失败各一条 `console.warn`/`console.info`，绝不静默；失败只回退，不影响插件其它功能。
- 代码：`src/features/kernel/runtime.ts`、`runtime-manifest.ts`、`src/features/kernel/client.ts`（`resolveKernelLaunch` 按 LOCALMATH_PYTHON > 内置 > 系统 python 依次尝试）、`src/index.ts`（apply 末尾后台触发）；打包脚本 `scripts/pack-kernel-runtime.mjs`；文档 `docs/内置内核分发.md`。
- 回归：`test-v3/r170-kernel-runtime.mjs`。
### 修：内核 linalg 行列式/范数/奇异值溢出时吐裸字符串 "inf"

一次性大压测（90 条常规+极端用例）发现：500×500 随机矩阵求 det，内核返回字符串 "inf"。数值确实溢出，但把非有限值当正常结果返回会误导调用方——`str(float('inf'))='inf'` 是**字符串**，绕过了 `_json_safe` 的 inf→null 归一，JS 侧 JSON.parse 照常能读，于是被当成有效数据。

- 修复：`kernel/localmath_kernel.py` 的 `cap_linalg` 对 det / norm / svd 结果加 `np.isfinite` 检查，非有限即抛 `DOMAIN_ERROR` 并给建议（改用 rank / 条件数判断可逆，或分块、对数行列式），TS 侧映射为 `no_solution`。
- 回归：新增 `test-v3/r169-kernel-finite.mjs`（9 项：静态源码检查 + det2x2/norm/svd 正常 + det500 报错，成对断言）。
- 同批其余结论：15 条 FAIL 属探针写法或「该拒绝已拒绝」（1/0、0/0、log(0)、asin(2)、溢出、注入、未知 operation/能力/单位/分布等），2 条显示取舍（1 m³→1000 L、1000000 m 不缩写 km，数值均正确、不修），无其他产品缺陷。

### 测试：真实场景多域锚点 2（r168，第十七批压测）

第二批 20 条物理/化学/天文/金融/概率/统计/内核场景压测，全部通过、无缺陷，固化为回归：单摆/库仑/声速/逃逸速度、摩尔浓度/理想气体、复利、单位 K/bar/eV、泊松/指数/卡方分布、线性回归、透镜方程，以及 Python 内核 integrate/combinatorics/number_theory/finance(BS/NPV)。附记：单摆须写 2*pi*sqrt(1 m / (9.81 m/s^2))——不加括号时 mathjs 左结合成 Hz²，sqrt 后为 Hz，属表达式歧义而非缺陷。r168 共 20 项全绿。

### 测试：20 条真实场景多域锚点（r167，第十六批压测）

本轮以 20 条真实工程/电学/运动/代数/概率/线代/内核场景压测，全部通过、无缺陷，固化为回归：单位链 8 条（20 kN / 15 J / 6 N / 10 kg / 3.6 MJ / 9.09 A / 27.78 m/s / 3 m³）、代数三角大数 5 条、概率分布 2 条、线代 2 条（det / inverse）、二次回归 1 条、Python 内核 2 条（linalg eig / special erfc）。r167 共 20 项全绿。

### 修：单位显示不按 SI 前缀重整（0.5787 MJ 应为 578.7 kJ）

- 缺陷：`0.5*1500kg*(100km/h)^2` 显示 “0.5787 MJ”（尾数 <1），mathjs 用固定前缀输出，不按量级选前缀。
- 修复：`src/core/format.ts` 新增 `rebalanceUnitPrefix()`，`normalizeDisplayedUnit` 前置调用，把尾数重排到 [1,1000) 的 SI 前缀（G/M/k/空/m/u/n/p）；同时保护：单位名已是该量纲标准写法（`unitStr === expected`，如显式 `to J` 得到的 `J`）时原样保留，避免 `1 kWh to J` 被改成 `3.6 MJ`。
- 守护：`test-v3/r166-unit-prefix.mjs`（12 项）：动能 578.7 kJ、`1 kWh to J`→3600000 J 不被改、45 kN*m→45 kJ 不动、1 km/h 不越界不动。

### 修：复合单位显示被冷门单一名污染（第 5 次复发，黑名单改反向白名单）

第十四批真实场景压测发现：`10 kN/m * (6 m)^2 / 8`、`45 kN*m` 显示成 `4.5e-40 foe`
（超新星能量）或 `0.039… erauDonumOttoman`（奥斯曼面积）——数值对，但单位是 mathjs
随手挑的冷门单一名，读者完全看不懂。

- 根因：`src/core/format.ts` 的 `normalizeDisplayedUnit` 用黑名单 `OBSCURE_NAMES`
  枚举（tonf/Ba/cfm/raddose…）抓冷门单位，而 mathjs 能挑的单位是无穷的，黑名单
  永远追不上——这是同一坑第 5 次复发。
- 修法：改**反向白名单**。补全标准量纲表（面积 m^2、体积 m^3、密度 kg/m^3），
  新增常用单位保护集 `COMMON_DISPLAY_UNITS`（约百项，m/km/J/kJ/kN/m/s/km/h/mph…）；
  判据改为「单一具名单位 + 该量纲有标准写法 + 名字不在保护集 → 归约到标准写法」。
  `km/h`、`kJ`、`mph` 等用户常见或显式 `to` 的单位一律不动。
- 细化（防回归）：cz 前缀的中文古制合成单位名（`担`→`cz1s68`）、用户命名空间单位（如 `zli`）
  也必须受保护。做法是加 `!/^cz[0-9a-z]+$/`、`!/^cn[a-z]+$/` 两条正则豁免，并由 `src/service.ts`
  的 `registerUnits` 在创建单位后调用 `registerProjectUnitName(name)` 登记到 `PROJECT_UNIT_NAMES`
  集合（`src/core/format.ts` 导出）。注意数据表单位不能进保护集——`src/data/units.json` 本身收录了
  `foe`，若把数据表名字都登记保护，`45 kN*m` 又会显示 4.5e-40 foe（踩过一次）。
- 结果显示：以上表达式现在显示 `45000 J` / `45 kJ` / `36 m^2`；`45 kJ`、`1 kJ`、
  `10 kN/m` 保持不变。

守护：`test-v3/r165-unit-display.mjs`（20 项）——静态断言反向白名单与面积/体积键，
成对断言「冷门单一名→标准写法」与「常见单位/显式 to 不被改」，并核对 `1 km/h`
数值 = 0.27777778 m/s、正文已按 displayPrecision 截断（`value` 数据通道保留 BigNumber
全精度，不作为显示守护对象）。

### 性能：内核四类重计算输入加规模提示 + 三处热点向量化（GPU 评估 P1 落地）

GPU 适配评估结论是「不建议 GPU 化、改走 P1 软件优化」。本轮落地其中风险可控的两项：

- **规模提示（只提示不阻断）**：`kernel/localmath_kernel.py` 新增 `_KERNEL_SIZE_LIMITS`
  （linalg 方阵 >500、FFT >2^20 点、MCMC 总采样 >1e6、kriging 样本 >2000）与 `_budget_notice`，
  在 `call()` 里对超阈输入附加中文提示（透传 `outcome.notice` → 最终 `notice`），让调用方在
  30 s 超时前就知道「这个规模会很慢」，避免被误判为内核卡死。大输入本身合法，仍照算。
- **三处热点向量化（等价验证）**：`_kriging_variogram` 双 for → `pdist`+`triu_indices`；
  `cap_stats` bootstrap → 一次 `rng.integers` 批量重采样；`cap_cox` 偏似然（特征 ≤32）→ 前缀 `cumsum`。
  自检覆盖样本范围，结果与旧实现 allclose / 逐位一致。

守护：`test-v3/r163-perf-budget.mjs`（15 项）——源码静态断言四个阈值与判据、端到端 linalg/fft
的「小输入放行 + 大输入提示 + 提示不阻断」。BigNumber→float64 主路径因会降精度、破坏精确断言，
本轮不改，待确认是否接受精度变化。

### 测试：16 个能力的 27 个 op 子命令可复现锚点（r164，第十三批压测产物）

能力级 74/74 已全覆盖，缺口在 op 粒度。盘点出 29 个未显式守护的 op（2 个为别名/待修文档，其余 27 个
可立即给手算锚点），新增 `test-v3/r164-op-coverage.mjs`（27 项）：

- linalg：svd 奇异值 4,3；norm Frobenius=5
- stats：ttest_ind 同组 t=0 p=1；pearsonr r=1；spearmanr ρ=1；norm_ppf(0.975)=1.95996
- number_theory：divisors(12)=6 个；nextprime(10)=11
- special：bessely Y0(1)≈0.088257；erfc(1)≈0.157299；gamma(5)=24；digamma(1)=-γ≈-0.577216
- combinatorics：5!=120；第一类 Stirling(4,2)=11；分拆 p(5)=7
- nonparam：kstest 单点 D=0.5；sysid：AR(1) a≈0.5 R²=1
- fuzzy：alpha_cut(0.5)=[0,1,1,1] 基数 3；survival：weibull 形状 k≈2.453
- ML：logreg 线性可分系数>0 准确率 1；actuarial：rate=0 准备金 V0=1.71 V1=0.81
- crypto：rsa 65^17 mod 3233=2790；signalproc：lowpass 直流增益 1、moving_average 中心=3
- transform：ilaplace 1/s→Heaviside(t)、ifourier 返回符号；plot：surface 2×2 返回 SVG

无 Python 时整套跳过并输出「通过 0，失败 0」。

### 测试：克里金/有限元/证明等 16 项领域能力的可复现锚点（r162，第十二批压测产物）

与 r161 同类：这批能力都在内核 Python 里且不是顶层 operation，必须 `{ operation: "kernel", capability: "<名>", ... }` 路由。新增 `test-v3/r162-domain-coverage-2.mjs`（17 项），每条取一个可独立手算/解析锚点：

- 克里金：平面 z=2x+3y 在 (0.5,0.5) → 2.5（4 样本等权 0.25）；经验变异函数 h≈1.138→γ≈4.333
- 敏感性：f=x²y @(2,3) 弹性 x=2、y=1；试验设计 2×2 → 4 次；Sobol 2 维 8 点星差 0.125
- 有限元：1D Poisson -u″=1 中点 u(0.5)=0.125
- 证明：命题等价性两侧不等价；归结证明三段论 valid=true（3 步）
- 信息论：二元等概熵=1 bit；Hamming(7,4) 1011 → 码字 0110011
- 图算法：最大流 0→3 = 4；代数数论：Pell x²-2y²=1 最小解 (3,2)
- 小波：Haar 一层重构误差<1e-12；最优控制：HJB LQ Riccati P=√2−1≈0.414214
- 博弈论：囚徒困境纯纳什 (行2,列2)；同调：实心三角形 Betti=[1,0,0]、χ=1

无 Python 时整套跳过并输出「通过 0，失败 0」。

### 测试：20 个领域能力的可复现锚点（r161，第十一批压测产物）

第十一批压测发现一个易错点：`queue` / `survival` / `actuarial` / `causal` / `kalman` / `mcmc` /
`diffgeom` / `category` / `lie` / `econometrics` / `ml` / `markov` / `grouprep` 等能力**不是顶层 operation**，
必须写 `{ operation: "kernel", capability: "<名>", ... }` 才路由到内核；直接用 `{ operation: "queue" }` 会报
「operation must be one of [...]」。

新增 `test-v3/r161-domain-coverage.mjs`（24 项），每条取一个可独立手算/解析的锚点：

- 排队论：M/M/1（ρ=0.8，L=4，Lq=3.2）、M/M/c（Lq=2.84444）、Little 定律（W=0.5）
- 可靠性：Weibull(2,1) MTBF=√π/2、R(1)=e⁻¹；生命表 qx=0.01×3 → l₃=97029.9、e₀≈3.4404
- 因果推断：DID=1.33333、IV/2SLS≈2.024、倾向得分 ATT=2（3 对）、潜在结果 ATE=2
- 卡尔曼（全 5 观测终态 4.93339）、MCMC 标准正态（均值≈0、sd≈1）
- 微分几何（平面测地线弧长 √2）、范畴（3 对象合法）、李代数（su(2) Casimir j=1/2 → 3/4）
- 面板固定效应（系数 1.7）、线性回归（y=2x，R²=1）、马尔可夫（稳态 5/6、1/6）
- 系统动力学（A×1.1¹⁰≈259.374）、群表示（S3 特征标表维数平方和 6）

无 Python 时整套跳过并输出「通过 0，失败 0」，不影响内置计算。
### 修：整数规划全不可用 + topology 顶层参数被丢弃（第十批压测产物）

一轮「真实场景」压测（蒸汽列车热力学、99 层编制、木星物理、方舟列车动能等 19 次调用）
发现 1 个真缺陷与 3 处「参数说明与实现不一致」：

| 问题 | 根因 | 修复 |
|---|---|---|
| 内核整数规划**全部失败**（`HiGHS Status 2: Model error`） | `_opt_bounds` 缺省返回 `(0.0, None)`，而 `scipy.optimize.Bounds` 的上界不接受 `None`（要 `np.inf`）——只要没显式给上界就必然报错 | 缺省改 `(0.0, inf)`；`Bounds(...)` 调用处再兜底 `None → ±inf`。实测 max `x=[2, 2] 目标 10`、min `x=[0, 0]` |
| `topology` 的顶层 `kind` / `levels` 被**静默丢弃** | `tool.ts` 把 `kind`/`levels`/`area` 都声明成 structure 的顶层别名，但 `dispatch.ts` 的别名合并列表只有 `area` | 别名表补 `kind`/`levels`；顶层 `kind` 自动注入 `building`/`vehicle` 对象（嵌套漏写 `kind` 也能用） |
| `hierarchy` 把「层数」当 `levels` 时提示含糊 | 入口 `missing_params` 只说「需要 levels/tree」，没点明 `levels` 是**名称数组** | 消息与 hint 补「levels 是层级名称数组（如 ["师","团","营"]），不是层数」+ 可复制示例 |
| `kernel number_theory` 缺 `op` 时消息是「未知 number_theory op：」 | `op` 为空也落进「未知」分支 | 空 `op` 改报 `ARITY_MISMATCH`「number_theory 需要 op」，hint 列全部可用 op |

**新增守护** `test-v3/r160-param-contract.mjs`（12 项）：MILP 默认无上界可解（max / min / 结构化
`solution`）、显式 `null` 上界无界时给 `no_solution` 而非 `internal`、structure 三种写法（顶层 kind + 嵌套、
扁平、规范嵌套）与载具扁平、`hierarchy` 数字 `levels` 的提示与 99 层 `3^99` 不溢出、数论缺 `op` 的 hint。

### 修：主动提醒的注入形状违反宿主契约（5 个会话日志整份无法加载）

**事故**（2026-12-01，另一会话定位）：插件在 `agent/pre-step` 里往消息流追加提醒，
写的是 `{ id, role: 'system', content: [块], source: { kind: 'system' } }`。
宿主持久化成 `user/message` 事件时按 role 硬校验（`message must have role "user"`），
第一条违规就中断 —— 于是**整份会话打不开**，且没有任何提示告诉用户是插件干的。
全库 277 个会话日志中 5 个受影响、37 条注入记录（提醒文本共 7,927 字符）。

**同一事故的第二个缺陷**：节流状态 `sessionStates` 只是进程内 `Map`，
DSH 每次重启就清空 ——「每会话最多 3 次」实际变成「每进程最多 3 次」。
ad4749dd 的 25 条记录正是「3 条一组 × 跨 7 个时段」的形状，用户完全感知不到。

**本轮按《注入红线》把纪律落进代码**（12 条 MUST，逐条对应）：

| 红线 | 改动 |
|---|---|
| M1 消息必须由宿主构造 | 动态取 `@deepseek-ai/dsh-llm` 的 `createUserMessage({content, source})`，role 与 id 由宿主补齐；`src/index.ts` 里手写 `role:` 字面量归零 |
| M2 kind 带命名空间 | `source.kind = 'dsh-math-calculator:reminder'` |
| M3 source 带 revision | `source.revision` = 提醒正文 sha1 前 12 位（同文案可判等） |
| M4 幂等来自已提交历史 | 新增 `injectionUsage(messages)`，从消息上下文里数本插件注入的条数与字符，不再只靠内存 Map |
| M5 只在 `enter` 且非空 | 原逻辑保留并加注释 |
| M6 await 后复查 abort | `aborted(payload)` 在 next / 建文案 / 取构造器 / 返回前各查一次 |
| M7 失败必须留痕 | 新增 `injectionLog(level, code, detail)`；原 `catch { return { kind: 'reject' } }` 改为先打 error 再降级 |
| M8 双预算 | `DetectorConfig.maxCharsPerSession`（默认 **1200**）+ 次数上限，两道闸都查 |
| M9 不自称系统消息 | 提醒首行 `【系统提示 · …】` → `【提示 · …】`（这条消息其实是 user 角色，显示在用户头像下） |
| M10 总开关 | `DSH_MATH_CALC_NO_INJECT=1` 时不注册 pre-step（静态提示仍在） |
| M11 失败降级不阻断 | 拿不到 `createUserMessage` 就 `return decision`，只打 `injection-degraded-to-section` 日志 |

**顺带修掉报告里的 P0-4**：`test/hook.mjs` 三条历史失败断言拿 `String(块数组)` 断文案，
得到 `[object Object]` —— 改成先 `filter(b => b.type === 'text')` 再拼接，该套件从 22/3 变 **25/0**。

**新增守护** `test-v3/r159-injection-contract.mjs`（24 项）：静态扫描「`role:` 字面量 = 0」
「注入走 createUserMessage」「总开关包住钩子注册」「catch 分支有留痕」，行为断言 role/id/kind/revision、
文案不以「【系统」开头、历史已有 3 条不再注入、单条 1300 字符触发字符闸、aborted 不注入、
空 messages / 非 enter 原样返回、成对反例（简单算术、已用过插件）。
`r135` 17/0、`r150` 88/0、`r151` 46/0、`test/detector` 38/0、`test/triage` 50 项、`test/generalization` 42 项全过。

**全量会话契约校验（M12）**：新增 `scripts/verify-session-contract.py`（`npm run verify:sessions`），
按宿主五类消息契约逐条校验所有会话。实测 **277 个会话 / 92,307 条消息 / 0 违规 / 0 解压失败**，
报告点名的 5 个坏会话（ad4749dd、446a6781、0c3aee27、7b879051、b7735fc2）现已全部干净。
校验函数自带反向自测（构造 role/source.kind 违规样本必须被抓），避免脚本本身「假绿」。
### 修：纯三次方程解不出来（algebrite 给的是符号根，没退数值根）

**来源**：压力测试第九批（蒸汽列车朋克 / 末日最小移动居所）。用户问「一万吨庇护所
按 4:1:1 的长宽高，尺寸多大」，写成 `4*x*x*x = 10000`，工具回
`错误[no_solution]: 这个方程没有找到实数解` —— 可 `x = 13.572088` 明摆着是解，
而且 `x^3 = 8`、`x^3 - 2500 = 0`、`x*x*x = 8` 四种写法一起失败，`x^2 = 4` 却正常。

**根因两层**：

1. `Algebrite.roots` 对纯三次式给的是符号式 —— `x^3-8` 返回
   `[-3/2+(-1)^(1/3)+1/2*i*3^(1/2), 3/2+(-1)^(1/3)-1/2*i*3^(1/2), -2*(-1)^(1/3)]`，
   `parseRootList` 一个都认不出（`values` 为空）。旧代码只在结果串为空或 `[]` 时才退
   `Algebrite.nroots`，符号式非空 → 永远不走数值根 → 误报「没有实数解」。
2. `Algebrite.nroots` 的复根带尾部省略号（`-1.000000...-1.732051...*i`），
   `parseComplex` 的正则认不出省略号，复根被丢（只修①会得到「1 个解」）。

**改法**（`src/features/numeric/algebra.ts`）：`values` 初始化即解析，判据由
「结果串为空 / `[]`」改成「`values.length === 0`」；`parseComplex` 先剥 `...` 再解析；
删掉末尾那个已不可能走到的 `else { values = parseRootList(text) }` 分支。

**顺手纠的文案**：原 notice 对所有含复根的方程一律说「解含复数根 —— 实数域内该方程无解」，
把**有实根**的 `x^3 = 8`、`x^3 + x = 10` 也说成无解。改为按实数根个数分支：
有实根时写「另有 N 个复数根（不在实数轴上）；要实数解就取其中的实根。」，
全复根（如 `x^2 + 1 = 0`）才保留原文案。

**实测**：`x^3 = 8` → `x = 2，x = -1-1.732051i，x = -1+1.732051i`；
`4x^3 = 10000` → `x = 13.572088`（回代与 2500 差 < 0.01）；
`x^2 = 4` → `x = -2，x = 2` 且无 notice。新增 `test-v3/r158-solve-cubic.mjs`（20 项）
守护四种写法、复根语义、二次/一次/无解/恒等/多未知数回归与回代精度。
### 修：units 的四类缺口（采集报告 84 条失败里的真问题）

**来源**：`D:/0cengxu/5-数学工具测试/使用频率采集结果/04_报告/终极反馈报告.md`
（17 会话、495 次调用、失败 84 条）。报告把 units 的失败归为「批量序列化」，
但逐条捞回参数后是四类不同问题；批量那条另有真因。

**① 无量纲比率换不了**：`1200 ppm to percent` 报
`Unexpected type of argument in function to` —— mathjs 的 `to` 只认带基准单位的 Unit，
而 ppm / percent 都是「1 个整体」的分数，没有基准单位。改 `src/features/numeric/units.ts`：
新增比率表（percent / % / 百分比 0.01、‰ 1e-3、ppm 1e-6、ppb 1e-9、ppt 1e-12）与 `ratioScale()`，
这类换算自己按比率乘除；一边是比率另一边不是时报 `unit_mismatch` 并说明「它没有长度、质量这类量纲」。
同时 `src/core/cjk-units.ts` 注册 ppm / ppb / percent，让 `evaluate` 里也能乘（`1200 ppm * 5` = 0.006）。

**② unitValue 只认 number**：调用方把 πr³/3 的算式填进 `unitValue`，旧实现静默退回默认值 1 ——
差三个数量级还不报错。改 `src/dispatch.ts`：字符串按引擎求值，求不出数报 `invalid_argument` 并点名；
`src/tool.ts` 的参数 schema 从 number 改 json。

**③ 缺别名**：`日`、`yr`、`㎡`、`㎢`。`src/data/units.json` 与 `src/units-data.ts` 同步补 day / year / m² 的别名；
`src/core/engine.ts` 手写别名表补 U+33xx 兼容符号（`autoCjkAliases` 只认汉字区，符号会被漏掉）
与两字母 `yr`（低于自动收入的 5 字符门槛）。

**④ 中文量级前缀**：`1 亿吨`、`247.5 亿平方公里`。引擎的量级展开故意要求「量级词后面不是汉字」
（防「亿万富翁」被误拆），所以 units 侧单独拆：`splitMagnitudePrefix()` 拆出
万亿 / 千亿 / 百亿 / 十亿 / 亿 / 千万 / 百万 / 十万 / 万，数值乘进去并给 notice；
目标单位带前缀时明确报错（不猜）。

**⑤ 批量真因（报告①的实质）**：条目写 `op` 而不是 `operation` 时，旧逻辑静默把它当 auto 执行，
报「auto 需要 expression / matrix」—— 与真实原因无关。改 `src/tool.ts` 的 `runBatchCalls`：
`operation` 缺失直接计失败并点名第几条。

**锚点**：1200 ppm = 0.12 percent；0.5% = 5000 ppm；1 亿吨 = 100000000 吨；3 万平方公里 = 30000 km²；
πr³/3（r = 1000 m）= 1.04719755 km³；30 yr = 30 年；1 日 = 24 h；5 ㎡ = 5 m²。

**守护**：新增 `test-v3/r157-units-gaps.mjs`（26 项，含「该拒的拒 / 该放的放」成对断言）。

### 修：批量求值的条目键，balance 的三张事实源（同一类病：文档与实现对不上）

**来源**：压力测试第六批（7 组真实提问、22 次调用）。

**缺陷 1（evaluate 批量）**：单条调用的主参数叫 `expression`，批量条目的键却是 `expr`。
照单条习惯写 `{label, expression}` 时，`evaluateBatch` 拿到 `undefined` 传进求值器，
TypeError 被 catch 成「失败[error]：Cannot read properties of undefined」——四条一起废，
报错还看不出该改什么。改 `src/features/numeric/evaluate.ts`：兼容 `expression` 别名；
两者都没有时报 `missing_params` 并点名「第 N 条没给 expr」。参数说明同步（`src/tool.ts`）。

**缺陷 2（balance）**：同一个键在三处各写一套 ——
`BALANCE_ITEMS`（真正盘点的项）是 `grain water energy land fiscal army info`；
`ITEM_FAMILY`（单位族校验）把军费登记成 `military`；help 写的是 `finance / military / information`。
后果有两层：按 help 写 `military` 时单位被按货币校验（填「人」直接报族错）；
即使单位填对，`checkBalance` 也只认 `BALANCE_ITEMS` 的键，未知键被**静默跳过** ——
结论少了一项却看着正常，比报错更危险。改 `src/features/graph/balance-op.ts`：
族表键名改 `army`；旧键名映射成真键并给提示（`military`→`army`、`finance`→`fiscal`），其余自由命名仍可盘点（`checkBalance` 本就支持扩展项）—— 硬拒会打断这条扩展性；
help 改成真键名，并写明 `army` 是军费（货币）不是兵员人数 —— 人数的粮耗算进 `grain`。

**锚点**：`[4,4,4,3]` 编制展开 277 节点 / 276 边 / 5 代（末级班 192）；
尺寸 ×10 平方立方 → mass ×1000、area ×100、单位承载负载 ×10；
军费 3e7 对 3e8 = 1000%（充裕）；粮/水/能三项最短板判到水（83%，缺 3.00e+8 m³/年）。

**守护**：新增 `test-v3/r156-batch-balance-keys.mjs`（24 项，含 help 键名与实现一致性的 4 项）。

### 修：编制简写与 feasibility 约束 id —— help 承诺了、实现没做的两处

**来源**：压力测试第五批（10 组真实提问、14 次调用，11 通 3 败）。

**缺陷 1（dependency）**：help 教 `{dependency:{levels:["师","团","营","连","班"], tree:[3,3,3,3]}}`
展开编制，实现只认 `nodes` + `edges` —— 照 help 写必报 `missing_params`。
编制树是作者最常问的（一个师多少人、几层传导），让他自己拼 121 个节点和 120 条边不现实。
改 `src/features/graph/dependency.ts`：接口加 `levels?` / `tree?`，新增 `expandHierarchy()`（命名 师1、团1..团3、营1..营9）
与 `normalizeDependencyInput()`；校验 levels≥2、`tree` 长度 = levels−1、每项 ≥1 整数、末端 >5000 拒绝。
实测 `[3,3,3,3]` → 121 节点 / 120 边 / 5 代，L0 师1、末级班81。

**缺陷 2（feasibility）**：help 写「键名可自取（英文/拼音都行）」并示例 `soldierCount`，
实现只认 11 个固定约束 id → 一律 `unknown_symbol`。改 `src/data/help.json` 如实写明「键名必须是约束 id」
并列出全部 11 个（creatureHeight / flyingCreatureMass / swimmingCreatureMass / buildingHeight / mountainHeight /
towerAspectRatio / cityPopulation / empireRadius / agriculturalSurplus / flyingVehicleAltitude / dayLength），
示例改 `{cityPopulation:9.2e10, buildingHeight:3000}`（9.2e10 人 → 超前工业上限 986030 人 = 93303.70×）。

**另删死代码**：`src/dispatch.ts` 里 dependency 的 `typeof args["start"] === "string"` 分支永远走不到
（`start` 在参数表里登记为 number，tool 层先拒），起点入口只认 `traceTarget` 或 `dependency.node`；
help 补一句 `direction:"upstream"` 看上游。

**守护**：新增 `test-v3/r155-dependency-feasibility.mjs`（26 项，含 help 文案与实现一致性的 4 项 ——
这一批的根因就是文档承诺与实现对不上，所以让测试直接读 help 正文判一致性）。

### 修：压力测试第四批 —— 超越方程解不出、公式必填栏恒为「（无）」、eigen 按 help 写法崩

**来源**：拿 39 份真实对话导出（《战锤 40K 世界观推演》1106 万字）里的原始提问逐条模拟调用，暴露三处真实缺陷。

**缺陷① 超越方程一律「解不出来」**：真实需求「合金在大气里衰减到一半要多久」→ `solve 'exp(-0.005*t) = 0.5'` 报 `invalid_argument: 这个方程解不出来（Stop: nroots: polynomial?）`。`x^2 = 2^x`、`100*e^(-t/5) - 20*t*e^(-t/5) = 0` 同样全灭 —— 而衰减、饱和、交点这类方程在工程推演里比多项式多得多。

改法：`nroots` 失败后回落到数值扫描求根（`scanNumericRoots`：三档窗口 ±10 / ±100 / ±1e3 逐段判符号 + 二分 80 次 + 下溢伪根过滤 + 去重），并用浮点引擎做扫描（BigNumber 下 `2^3800` 单点求值几十毫秒，扫 6000 点要 16 秒）。结果带 notice「这是超越方程：用数值扫描求的实根」。

锚点：`exp(-0.005t) = 0.5` → 138.629436（= ln2/0.005）；`x^2 = 2^x` → −0.7666647 / 2 / 4；极值方程 → 5（220ms 首调、34ms 后续）。精确解不受影响：`2x+4=10` → 3、「x^2−5x+6=0」→ 2、3。

**缺陷② 公式检索的「必填」栏永远是「（无）」**：`formulas query="逃逸速度"` 说 escape_velocity 无必填，真调用却报「缺必填参数：M、r」。根因是检索用 MiniSearch 的命中对象，而 `storeFields` 只有 id/name/expr/unit/desc/cat，不含 params。改法：命中后按 id 回查原表（`queryFormulas` 与 `searchFormulas` 都改）。现在显示「必填: M, r | 可选: G=6.6743e-11」。

**缺陷③ eigen 按 help 教的写法调用直接崩**：help 的线性代数主题示例写 `{expression:"eigen([[2,0],[0,3]])"}`，而 dispatch 的 eigen 只读 `matrix` —— undefined 走进错误消息构造，碰 `JSON.stringify(undefined).slice`，抛 `TypeError: Cannot read properties of undefined (reading 'slice')`。这是本项目第四次踩「JSON.stringify(undefined) 没有 .slice」这个坑，前三次都在测试里，这次进了产品代码。

改法：eigen 同时接受 `matrix` 与 `expression`（新增私有 `matrixFromExpression`，取第一个括号配平段再 JSON.parse）；缺参报 `missing_params`；`toRows` 的错误消息对 undefined 兜底。

顺带记一笔容易踩的入口错：线性代数**没有** `operation:"linalg"` —— help 的主题名是 linalg，但 operation 是 `matrix`（矩阵画像）/ `system`（解方程组）/ `eigen`。help 已能按 matrix、eigen 别名反查到同一主题。

**守护**：`test-v3/r153-solve-transcendental-eigen.mjs` 25 项全绿（超越方程 4 例含「无实根要明确报错」、精确解不退化 3 例、公式必填栏 5 例含「零命中仍零命中」、eigen 两种写法与缺参 5 例、矩阵入口 3 例）。


### 修：压力测试第三批 —— 小数系数解不出、科学计数法被当未知数、单位换算短语不识别

**缺陷① 小数系数的方程一律 `no_solution`**：真实提问「每公里 0.3 元，20 万够跑多少公里」→ `solve '200000 = 0.3*x'` 报「这个方程没有找到实数解」。根因两层：algebrite 的 `roots()` 是精确引擎，遇浮点系数直接抛 `Stop: floating point numbers in polynomial`；退到 `nroots` 后输出 `666666.666667...`（尾部省略号），`Number(chunk)` 得 NaN，整条解被丢掉。

改法：`decimalConstantsToFractions()` 在交给 `roots` 前把小数常量转成分数表达式（`0.3` → `(3/10)`），走精确路径；`parseRootList` 再剥掉尾部省略号兜底。锚点：`0.3x = 200000` → 666666.666…（精确 2000000/3）。

**缺陷② 科学计数法的 `e8` 被当成未知数**：`solve '50000*p = 0.5*1.2e8'` 报 `singular: 2 个未知数`。变量扫描的标识符规则把 `1.2e8` 里的 `e8` 匹配成变量名，跳过列表只有 `e`。改法：扫符号前先抹掉指数部分。锚点 → 1200。

**缺陷③ `units` 收到「1 tce to GJ」静默回 469 条单位族目录**：问题在于 `unitFrom` / `unitTo` 皆空就判成「概览」，而句中明明写了换算 —— 调用方拿到一屏目录却没有数。同一个表达式交给 `evaluate` 却能算对（29.3076 GJ），两个入口行为不一致。

改法：`units` 新增 `parseConversionPhrase()` 解析「<数值> <源> to/in/->/→/换算成/换算为 <目标>」（非贪婪，保证 `1 in to cm` 的 from 解析成英寸）；解析不出而 expression 非空时在概览里带 notice 说明「这不是换算结果」。锚点：`1 tce to GJ` → 29.3076、`1 bbl to L` → 158.98729493、`1 in to cm` → 2.54、`2 km to m` → 2000。

**守护**：`test-v3/r154-solve-decimal-units-phrase.mjs` 20 项全绿（含成对断言：`gallon` 有口径提示、`gallonus` 无提示；`unitValue` 优先于 expression）。

### 新增：四个「写了没接线」的模块接上真实入口

**问题**：`src/` 里有四个模块实现完整、注释齐全、测试直接 import，但产品代码零调用 —— 声明了却没有入口，AI 永远看不到。

| 模块 | 之前 | 现在 |
|---|---|---|
| `src/features/numeric/unit-custom-op.ts` | 无 `unit_custom` operation | 新增 `unit_custom`：`action2` = add / list / remove / check，自设单位落盘（`DSH_MATH_CALC_HOME`），重启仍在 |
| `src/core/units-default-policy.ts` | 只被两条注释提到 | `units` 换算对 15 个有争议裸名（gallon / ton / ft / btu …）附口径提示与 `value.defaults` |
| `src/features/routing/cache.ts` | route 每次重算 | `routeDomain` 走 LRU（1024），`value.cache` 给 `{hits,size}`，`routeCacheStats()` / `clearRouteCache()` 可观测 |
| `src/features/deduction/solar-validation.ts` | 零引用 | `astro` 新增 `action:"solar-validation"`：拿地球/火星/金星/泰坦四个锚点自证气候拟合 |

**实测锚点**：

- 太阳系外推：地球 +4.7 K、火星 +3.9 K、泰坦 −3.4 K 判 good；金星 −118.9 K 判 `out-of-domain`（92 atm 超级温室，线性温室模型表达不了）；`goodCount` 3、`maxErrorK` 118.905。
- 单位默认口径：`gallon → 4.54609 L` 附「默认国际（英制 Imperial）加仑」提示，`gallonus → 3.785411784 L` 无提示（成对，证明提示只给裸名）。
- 自设单位：`{display:"维尔", dimension:"length", factor:1200}` → 注册名 `uX1ohqcut`、`1 维尔 = 1200 m`，落盘、list、remove 全通。

### 修：自设单位「改了重来」走不通 —— 两个缺陷

**缺陷①（校验）**：add 成功后用同一份定义再 `check`，报「注册名与已有单位冲突。自设单位不能覆盖标准单位」。根因是 `collectExisting()` 把自己的自设单位也算进「已有」，而 `validateCustomUnit()` 对撞名一律当硬错 —— 与 `appendCustomUnit` 注释写的「同名则替换（便于改了重来）」自相矛盾。顺带发现 mathjs 的 `Unit.UNITS` 会把注册过的自设单位也收进去，光从 `customUnits` 里剔不够。

**改法**：`validateCustomUnit()` 加第 4 参 `own`（自设单位自己的注册名与显示名）。撞**标准单位**仍是硬错；撞**自己的**上一个自设单位只给 warning「再 add 会覆盖它」。显示名撞自己的注册名仍判硬错 —— 归一阶段会把 `1 uX1ohqcut` 改写成新单位，旧换算会错。

**缺陷②（注册）**：校验放行后 `math.createUnit(name, { definition })` 仍抛 `Cannot create unit "…": a unit with that name already exists`。改走 mathjs 三参签名 `createUnit(name, definition, { override: true })`（`options.override` 时先 `deleteUnit`）。

**结果**：`r152-orphan-wiring.mjs` 45 项全绿，含成对断言 —— `display:"kg"` 硬拒且文案含「标准单位」，改 factor 覆盖后 `count` 仍为 1、list 显示新倍数。

**文档**：`astro` 与 `units` 两节 help 补【模型外推自证】【自设单位】；SKILL 的 operation 数 68 → 69，新增两行能力。help 里 `{operation:...}` 片段会被 `r62` 抽出来真跑，`remove` 示例在空表上必失败，所以写成不带该格式的说明文字。

### 修：world 对齐测试放行「输入回显」（14 项红转绿）

**现象**：全量 213 套 / 5387 项里，`deduction-world-parity` 单套报 14 项红，全部长得像 `inputs.planetMass: type old=undefined new=number`。

**不是回退**：`snapshotWorldInputs()` 只回显本次显式传入的参数（undefined/null 跳过），是新实现多出来的一组键；旧快照里根本没有这些键，所以被当成「类型不一致」。

**改法**（只动测试）：允许「旧快照无、新实现有」且键名以 `inputs.` 开头的新增，但同时追加一条更严的断言：这些新增键必须与传入参数**一一对应且取值相同**，数量也要对得上。别的位置多键、老实现少键，照旧算失败。文件头注释从「两类允许差异」改成三类。

**结果**：`39 通过 / 0 失败`（原 17/14）。

### 新增：`route` 接入任务分诊 —— 死代码 `triage.ts` 变成真实入口

**修的断点**：`src/triage.ts` 早就写好了四条路（直答 direct / 对账 reconcile / 推演 deduce / 查证 lookup）、每条路的入口 operation 与「可跳过哪几步」，`triageTask()` 与 `renderTriage()` 都有注释有实现 —— 但全项目**零调用**。声明了却没入口，AI 永远看不到这份判断。

**改法**：`route` operation 在整句自然语言上调用它。

- 新增导出 `looksLikeProse(text)`：含两个以上汉字才算人话。纯符号表达式（`3 kg*m/s^2`、`x^2-5x+6`、`integrate x^2`）已有计算域答案，再塞一句「走直答路线」只是噪音。
- `route` 的 `value` 新增 `triage` 键（未命中为 `null`，键恒在），正文多一行 `【分诊】… 走 **reconcile** 路线：入口 balance / consistency / ledger（可跳过 9 步）`。
- help 目录的 pipeline 节【分诊】段补了这层说明；SKILL 的「分诊与编排」行同步。

**实测**（`test-v3/r151-route-triage.mjs`，46 项）：

- `这批账对不对，收入 120 支出 85` → `reconcile`，入口 balance / consistency / ledger；`查一下历史上这个时期的地图` → `lookup`；`这个星球的重力是地球的 1.4 倍，气候会怎样` → `deduce`（skip 为空，11 步按需取）；`把 100 km/h 换算成 m/s` → `direct`（计算域同时判 units）。
- 反向：`3 kg*m/s^2` / `x^2-5x+6` / `integrate x^2` / `12*(3+4)` 的 `triage` 全是 `null`，正文不含分诊行，计算域照旧（units / int_poly / int_poly / exact_arith）。
- 闲聊 `今天天气不错，出去走走` 不套流程（`triage=null`），但计算域仍给 `fallback` —— 兜底必存在这条老契约没破。
- `looksLikeProse` 边界：`3 千米` 命中（两个汉字，中文单位也算人话）、`1 个` 不命中、纯 ASCII 不命中、空串不命中。
- `triageTask` 边界：空串返回 `undefined`（不强行套流程）、对账优先于直答、直答的 skip 恰好 11 步。
- `r148-orchestration` 24/0 未回归，`r62-doc-consistency` 96/0（help 的 17 个 operation 示例仍可运行），`skill-sync` 39/0。

### 修：检测器把日期/编号/范围当算式（误伤全清）

**症状**：几乎每条带日期的消息都会弹一次「数学计算器可用」，提醒正文里明写「检测到的算式片段：`2026-11`」「`11/30`」。

**根因**：`EXPRESSION_PATTERNS` 第一条「完整算式」（weight 0.65）用数字-运算符-数字的形态匹配，分不开减号与连字符；`NEGATIVE_PATTERNS` 只有行首年份与版本号两条，没有 `YYYY-MM-DD` 与 `M/D`。减分也压不住——`2026-11-30` 的数字密度是 53%，扣 0.25 之后仍在阈值以上。

**改法**：新增导出 `stripIdentifierLike(text)`，按**等价长空白**替换（位置不变、数字密度同步下降、候选片段不被污染），`detectMathNeed` 开头先过一遍：

- 无条件剥：中文日期（`2026年11月30日`、`11月30日`）、时刻（`15:45:59`）、ISO 日期与时间戳（`2026-11-30T15:45:59`）、三段以上编号（`978-7-111-12345-6`、`138-0013-8000`）、年份加月份（`2026-11`）。
- 有上下文证据才剥两段 `A-B` / `A/B`：后跟量词（`3-5 个人`、`2-3 天`）、附近 8 字符有编号词（`3-204 房间`、`12/345 页`）、斜杠形态且附近有日期词、月-日形态且后一个字符不是运算符（`11-30 更新` 剥掉，`1-2+3` 保留）。

另三处计分修正：

- 物理/工程词从「+0.35 直接算强信号」改成弱计分 +0.1，只有同时出现疑问或变化词才补偿回原分 —— `功率 100 kW` 这类纯陈述不再进 forced 档。
- 纯陈述折扣：句子没有算式形态、没有问号、没有算/求/推/解/换算这类动词时，score 乘 0.6 并扣掉中文数量词与「带单位数值」分。`3.5 万人口` 从 0.85 降到阈值下。
- 算式形态（完整算式/方程/数学符号/幂/函数）**不打折** —— `2+2`、`∫x²dx 的结果` 一个疑问词都没有，但它们恰恰是该接的活。

候选片段不再收「带单位数值」：`100 kW`、`25°C` 是提到一个量，不是算式，它们曾被原样列进提醒正文。

**实测**（`test-v3/r150-detector-false-positive.mjs`，88 项）：40 条误伤 0 触发（日期 4 种、电话/房间号/页码/ISBN、范围 3 种、纯陈述 3 种），15 条真阳性全部提醒（`把 CSV 里所有销售额加起来` 分数只有 0.33，但 forced 档仍然提醒），`128 除以 4 是多少` 正确判 simple 不提醒。既有 `test/detector.mjs` 38/0、`test/triage.mjs` 50/0、`test/generalization.mjs` 42/0、`r135` 17/0 全绿。

**未动**：`test/hook.mjs` 有 3 条失败，是 r135 把 content 改成块数组后就红的（`String(content)` 得到 `[object Object]`），属遗留 `test/` 目录、不在 `test:report` 全量里。


### 改：P3 体感层改由世界重力算出（不再 pending）

**断点**：`derivation` 的 P3 层三张卡原来写死 `NaN` 加一句「world 没有骨骼强度与体重输入，本层不判（不替作者编）」，而同一份数据 `observer.ts` 的 `perceive()` 早就算得出来 —— 两个模块各说各话。另外 `heightScaleRatio` 用的 1.8 与 observer 的 `bodyLength 1.7` 也不一致。

**改法**：P3 三卡统一走 `perceive(OBSERVERS[0], profile.planet.surfaceGravity, profile.atmosphere.scaleHeightM)`，用 `judge('P3', ...)` 填值，note 注明「与 observer 同源」；`INTERFACE_CARDS.P3` 的骨骼卡给档位 `allowed [3,100]` / `marginal [1.5,300]`（地球大象约 4 到 8，低于 1.5 就撑不住自己）。

**实测**（`test-v3/r149-body-feel-coupling.mjs`，16 项）：地球骨比 5.0（allowed）；1.4 倍重力约 3.57（仍 allowed）；2 倍约 2.50（marginal）；4 倍约 1.25（forbidden，撑不住自己）；与 `derivation:'observer'` 的 `boneRatio` / `reactionRatio` 逐位同数，12 位内一致。`deduction-derivation.mjs` 的旧断言「缺骨骼输入 → pending，不编数」改为「由重力算出、与 observer 同源」，142/0。


### 新增：help 目录补「编排与路由」节 —— 三个真实 op 首次对 AI 可见

**修的断点**：`pipeline` / `route` / `verify` 一直是可用的真实 operation，但 `{operation:"help"}` 的目录里一个字都没有（grep `pipeline` / `编排` / `route` / `verify` 全 -1）。AI 读目录时只看到 evaluate/world/derivation，永远不会想到「把多步串成一条 DAG」或「先分诊再算」——这两个能力等于对 AI 不存在。

**改动**：

- `src/data/help.json` 新增第 67 节 `pipeline`（tier core，weight 39）：【编排】`workflow:[{as,op,args,needs?}]`、`{{步骤.字段}}` 引用、拓扑排序与环检测、`value:{steps,order,edges,trace,last}`；【分诊】`route{expression}` 给出计算域；【互验】`verify{symbolic,numeric}` 的 pass / fail / unverifiable 三态与容差档。现 67 节、97673 字节。
- `src/features/help.ts` 的 `MODELING_KEYS` 插入 `pipeline`，该节进「建模与推演」段。
- 节数两处同步 66 → 67：`src/awareness.ts`、`skills/world-deduction/SKILL.md`；SKILL 的 help 行补「含 pipeline/route/verify 细则」。
- `dispatch.ts` 的 `runPipelineSpec` 步骤执行包 try/catch：失败时报「编排第 N 步 name（op）失败：<原因>」，hint 追加「已完成：a → b；后续步骤没有执行。修好这一步后可整条重跑（步骤无副作用，重复执行安全）。」原先异常裸冒泡，AI 只知道失败，不知道第几步。

**实测锚点**（`test-v3/r148-orchestration.mjs`，24 项）：

- 目录首行「math_execute 能力目录（67 节）」，含 pipeline / route / verify；`helpTopic:"pipeline"` 取到全文（含 `{{`、计算域、容差）。
- 两步编排 `evaluate 2+3` → `evaluate {{a.value}} * 4` = **20**，`order = a,b`。
- 失败定位：第 2 步 solve 传 `x+1` → result「编排第 2 步 b（solve）失败：方程必须有一个等号（收到 0 个）」，hint 含「已完成：a」。
- 环 `a↔b` → `invalid_argument`，消息「步骤之间存在环：a → b」。
- route：`3 kg*m/s^2` → `units`；`integrate x^2` → `int_poly`；缺 expression → `missing_params`。
- verify：1 vs 1.00000000001 → `pass`；2 vs 3 → `fail`（`ok` 仍为 true，结论在 `value.verdict`）；`singular:true` → `unverifiable` 且不算失败。

**坑（写测试时踩的）**：`evaluate` 的 `value` 是**裸数**（`value === 5`），不是 `{answer}` —— 引用要写 `{{a.value}}`。整段占位符保留原类型，混在表达式里则 `JSON.stringify` 拼接。


### 新增：世界参数接力（world → 五个下游 op）+ pipeline 跨 op 编排

**修的断点**：以前先跑 `world{planetMass:1.4}` 再跑 `derivation{derivation:"pipeline"}`，后者的「逃逸速度/热速度」恒为 22.5（地球默认），且毫无提示——看起来像接上了，其实是巧合。根因是 `derivation-op.ts` 里 12 处 `input["world"] ?? {}` 各自回退空对象，而 `WorkspaceData.world` 这个槽位早就存在（注释写着「世界参数（可选的当前设定）」）、却从没人写也没人读。

- `world` 的 `value` 新增 `inputs`：只回显作者显式写了的键（不复制 27 个默认值，避免两个事实源），并把它记进当前工作区的 `world` 字段，`notice` 告知记住了哪些键。
- `derivation` / `impact` / `feasibility` / `quick_feasible` / `topology` 在 `world` 缺省时读工作区那份，并在 `notice` 声明来源；显式 `world:{...}` 永远优先，`world:{}`（空对象）明确表示要回地球参数。`topology` 还会把继承来的 world 并进 `topology.world`。
- 空 inputs 覆盖有旧记忆的工作区时**不静默**：提示「本次没改任何星球参数，但工作区还记着上次的 X；要用地球参数请显式传 world:{}」。
- `workspace list` / `switch` 的计数里加「世界参数 N」，让这份记忆可见。

**实测锚点**（`test-v3/r147-world-relay.mjs`，31 项）：同一半径下速比 ∝ √planetMass —— 继承 1.4 得 26.6、显式 1.4 得 26.6、显式 2 得 31.8（地球基准 22.5）；限高 ∝ 1/重力 —— 地球 4903 m、`planetMass=2` 时 2451 m；`feasibility` 报告「地球的 2.00 倍」；新建工作区不继承；pipeline 内 world→derivation 自动接力（planetMass=4 得基准 ×2）。

**SKILL** 补了「世界参数会自动接力」与 `pipeline` 的 `{{步骤.字段}}` 用法，并拆开两处被粘坏的能力表行。

### 新增：W20 复核 —— 31 个 ✗ 项里 19 个已补上（内核能力 73 → 74）

对 `docs/子能力穷举清单.md` 里剩余 31 个 ✗ 项逐项判定：**19 项用已装的 sympy/scipy/numpy 能做，12 项确实必须 Macaulay2 / Singular / Lean 级外部系统**（自由分解、resolution、Ext/Tor、导出函子 5 项；Noether 环与局部化 2 项；同伦群；Riemann 面；Lean/Coq 交互式证明 2 项）。可行的 19 项全部实现，未引入任何新依赖。

- **新能力 `plot`**（SVG 数据通道，不渲染）：`function`（表达式折线，非有限点自动断段）、`heatmap`、`surface`（等轴测线框）、`network`（力导向布局）、`animation`（含 t 的表达式逐帧出 path，首帧附 SVG）。
- **AES**（`crypto` op=aes）：GF(2^8) 建表 + 密钥扩展 + 轮函数，支持 128/192/256 加解密。FIPS-197 权威向量全部命中（128：`69c4e0d8…`，192：`dda97ca4…`，256：`8ea2b7ca…`），三者解密回环成立。
- **线性实数算术 LRA**（`prover` op=lra）：Fourier–Motzkin 消元，支持 `<= >= == != < >` 与严格不等式，可行时用线性规划给 witness；非线性约束明确报「只支持线性」。
- **三维泊松**（`fem2d` op=poisson3d）：单位立方体七点差分，gridN 8→24 中心值 0.0549177→0.0560647 单调收敛，残差 ≤3e-13。
- **Hilbert 级数**（`algebra` op=hilbert）：Gröbner 首项算商环逐次维数，`<x²,y³>` → [1,2,2,1] 维数 0、`<x*y>` → 维数 1、全环 k[x,y,z] → 维数 3。
- **RS 码与卷积码**（`info` op=rscode / convcode）：GF(2^8)/0x11D、BM + Chien + Vandermonde 解幅值，RS(16,10) 纠 3 错成功、4 错明确报超能力；Viterbi 卷积码 `[1,0,1,1]` taps [7,5] → `[1,1,1,0,0,0,0,1,0,1,1,1]`，错 2 位仍零误码。
- **图平面性**（`graph_alg` op=planarity）：Boyer–Myrvold（networkx），同时报欧拉/二部上界是否被违反与旋转系统；K5、K3,3、彼得森图非平面，K4、立方体、C5 平面。
- **合冲模 syzygy**（`algebra` op=syzygy）：带表示追踪的 Buchberger，`[x,y,z]` 给出 3 条 Koszul 关系，每个生成元乘回原生成元求和恒 0（写入 `verification` 字段自检）。sympy 1.14 的 `polys.agca` 已实质废弃（`old_poly_ring().free_module()` 报 TypeError、`ideal()` 报 CoercionFailed），故不用它。
- **一维稳态热弹性耦合**（`fem2d` op=coupled）：解析解核验，自由端位移 5e-6、固定端位移 0 且 σ 极值 ±1e6、内热源 q=1 时 T̄=1/12。
- **其余 op 扩展**：`fractal` 加 Mandelbrot / Julia（9×9 逃逸率 66/81）、`dynamics` 加相图（谐振子闭合误差 5e-8）、`wavelet` 加 Morlet/Mexh/DOG 连续小波（脉冲对齐 peakIndex=4）、`ml` 加精确 t-SNE（8 点两簇 KL=0.12）。

**修掉的真缺陷**：

1. `constraints` 没进 kernel 分支的参数白名单，`prover:lra` 永远报「缺 constraints」——用正则搜 `constraints` 时命中的是 `case 'optimize'` 分支，属误判「已接线」。
2. `nodes` / `edges` 两个参数名已被 `integral_eq`（离散节点数）与 `topology`（结构化边）占用，zod 在工具层直接拒掉数组——新增 `nodeLabels` / `links` 两个独立参数，内核侧「新名优先、旧名兼容」。
3. `CAPABILITIES` 漏声明 7 个实现真读的参数（prover.vars、plot.nodes/edges、algebra.order/vars/degree），r124 判为隐藏参数——全部补进声明而不是加豁免。
4. CWT 用 `np.convolve(mode='same')` 时核比信号长会返回核长，`peakIndex` 越界——改 `full` 后中心切片；L1 归一化替代 L2，否则各尺度能量恒等 1、「能量峰」无意义。
5. 盒计数（W19 遗留的另一半）：实测已由 0.8935/1.4873 修正为 1.0/2.0。

**接线与测试**：`dispatch.ts` 白名单 +20 键、`tool.ts` PARAMETER_SPEC +20 条；新增 `test-v3/r146-kernel-new19.mjs`（66 项，全部走 `tool.execute` 端到端）；`r124` / `r140`（内核能力数 74）/ `skill-sync` / `r125` / `r126` 同步后全绿。清单计数 ✓282/◐21/✗108 → **✓399/◐2/✗11**，20 批工作流全部出列。
### 修复：盒计数边界错位与能力声明漏参数（W19 全量复跑发现）

- **盒计数维数偏低（真缺陷）**：`cap_fractal` 的盒计数拿「点集跨度 ÷ 尺度」当盒边长且不夹边界，末端点正好落到多出来的那一列盒里——100 点直线得 0.8935（应 1.0）、32×32 网格得 0.7471（应 2.0）。改为 `boxes = round(1/scale)` 整数划分、盒号夹到 `[0, boxes-1]`、拟合自变量用 `log(boxes)`，并把「箱数已接近点数」的饱和尺度剔除（默认尺度由 6 档收为 5 档）。实测直线 1.0、网格 2.0、Cantor 与 IFS 锚点不变。
- **能力声明漏参数（文档漂移）**：`CAPABILITIES` 六条声明补上实现确实读取、但声明里没写的键——`ode_num` 的 nodes/left/right、`survival` 的 dist（family 别名）、`signalproc` 的 ultimateGain/ultimatePeriod（ku/tu 别名）、`operator` 的 regTol、`grouprep` 的 lambda/mu/matrix、`algebra` 的 polynomials；三个新别名同时进 `kernelKeys` 与 `PARAMETER_SPEC`，否则会被静默丢弃。`r124` 复查后只剩已知的 `econometrics.x` 旧名兜底。
- **测试同步**：`r140` 能力总数 72→73（含 help 文本与 `1/72`→`1/73`）；`r145` 盒计数断言改为实测（counts `[4,5]`、boxes `[2,4]`、维数 `log(5/4)/log2`，并注明真实维数锚点在 `r114` 的 1.0/2.0）。

### W19：其余小项（misc 新增 + fuzzy / causal / fractal 扩，15 项子能力，19 批收官）

- 新增内核能力 `misc`（3 个 op）：`interval`（区间算术 add/sub/mul/div/pow，乘法取四个端点积的 min/max，偶数次幂跨 0 时把 0 补进候选，除数区间含 0 报 DOMAIN_ERROR）、`base`（2..36 进制互转，支持符号与小数位）、`round`（half_even 缺省 / half_up / floor / ceil / trunc，digits 可为负到百位）。
- `fuzzy` 扩 4 个 op：`relation`（max-min 合成，校验左列数 = 右行数）、`inference`（Mamdani 重心法，触发强度全 0 报 DOMAIN_ERROR 而不硬给重心）、`rough_approx`（下近似/上近似/边界域/近似精度）、`rough_reduct`（穷举属性子集保持正域不变，取列数最小者）；不带 op 仍是原 union/intersection/complement/alpha_cut/cardinality。
- `causal` 扩 5 个 op：`potential`（潜在结果表的处理组/对照组均值与 ATE）、`dag`（无向 DFS 枚举后门路径，第一步必须走反向边，调整集取路径第二个结点）、`pscore`（手写 logistic IRLS + 1:1 最近邻无放回匹配给 ATT，样本上限 2000）、`rdd`（断点两侧各一阶拟合，右截距 − 左截距即跳跃，两侧各需 ≥2 点）、`refute`（随机置换标签给 p 值与安慰剂均值/标准差）；不带 op 仍是原 did/iv。
- `fractal` 扩 3 个 op：`hausdorff`（二分求解 Σr^d = 1）、`ifs`（随机选变换迭代、丢前 10% 暂态、给盒维数估计）、`lsystem`（并行重写，长度上限 20 万，超限报 DOMAIN_ERROR）；不带 op 仍是原盒计数。
- 结构缺陷同批修：`fuzzy` / `causal` / `fractal` 三个函数原先都在第一行无条件解析主参数（隶属度数组 / 处理组对照组件 / 点集与尺度），导致关系合成、DAG、Hausdorff 这些不需要主参数的 op 根本调不通 —— 改为按分支惰性解析（`memberships()` / `series()` / `group_pair()` / 惰性点集）。
- 修 1 处真缺陷：`edges` 既没进 `PARAMETER_SPEC` 也没进 `kernelKeys` 白名单，`causal:dag` 收到的边被静默丢弃并报「缺参数」；两处补上后后门路径才能算出来。
- 实测锚点：区间 [1,2]*[3,4] = [3,8]、[-3,2]^2 = [0,9]；255(10) → ff(16)、1.5(10) → 1.1(2)；2.5 半偶舍入 = 2 而四舍五入 = 3、1234 保留到百位 = 1200；Cantor 集 Hausdorff 维 = ln2/ln3 = 0.6309298，0.5^d + 0.25^d = 1 的根 0.6942419；IFS 两个 0.5 收缩变换的盒维数估计 0.912648；L 系统 F+F--F+F 两次迭代 36 字符（16 个 F）；模糊合成 [[0.5,0.3],[0.4,0.9]]、Mamdani 重心 4、粗糙集近似精度 1 与 0、约简 [0]；ATE = 6−2 = 4、后门路径 [T,X,Y] 与调整集 [X]、倾向得分 ATT 3.6667（3 对匹配）、断点跳跃 3 且两侧斜率均 2、置换反驳 p = 0.034。
- 接线：`FALLBACK_CAPABILITIES` 加 `misc`；`kernelKeys` 补 25 个参数 + `edges`（补漏）；`PARAMETER_SPEC` 补 25 条；`skill-sync` 的能力排除集加 `misc`；`skills/world-deduction/SKILL.md` 能力数 72 → 73。
- 文档：子能力清单推到 ✓380 / ◐1 / ✗31，**进入 19 批 0 项**（W1–W19 共 244 项全部出列）；56 领域覆盖表的 #1 算术、#27 模糊与粗糙集、#35 因果推断、#56 分形几何四项因本轮补齐升为「完整 / 100%」（完整档 10 → 13、基本 31 → 28）；覆盖水分审计总分 106.5 → 111.5 / 201 = 55.5%。
- 测试：新增 `test-v3/r145-kernel-w19.mjs`（70 项全绿，含三处未知 op 与除零、非法进制、全 0 触发强度必须报错）；`r125` 四档计数同步 13 / 28，`r126` 口径同步 380 / 1 / 31 / 进入批次 0。
### W18：博弈、金融与密码（game / finance / crypto / dynamics 扩，17 项子能力）

- `game` 扩 4 个 op：`dominance`（任意 n×m 严格劣势迭代消去，行取 max、列取 min，给消去顺序与约化矩阵）、
  `shapley`（按位掩码给联盟值，权重 m!(n−m−1)!/n!，n≤12，给效率性与对称性）、
  `sg`（Nim：单堆 SG 即石子数、异或判先手胜负、给一步制胜着法）、`evolutionary`（2×2 对称博弈的内部不动点 (a22−a12)/Δ 与演化稳定判据）；
  不带 op 仍是原 nash/mixed。结构缺陷同批修：原函数开头无条件解析 `payoff` 且强制 2×2，Shapley/Nim 根本用不了 —— 改为按分支惰性解析。
- `finance` 扩 6 个 op：`binomial`（CRR 二叉树，步数 1..20000，call/put）、`montecarlo`（GBM 终值，给标准误与 95% 区间，同 seed 可复现）、
  `risk`（正态 VaR/CVaR 与 z 分位）、`greeks`（delta/gamma/vega/theta/rho，另给每 1% 波动的 vega 与每日 theta）、
  `sde`（GBM 与 OU 路径 + 解析均值/方差）、`rates`（Vasicek/CIR 的期望利率、方差与 Vasicek 零息债解析价）；不带 op 仍是原 black_scholes/npv。
- `crypto` 扩 4 个 op：`ecc_mul`（double-and-add 点乘）、`ecdsa`（签名 + 验签，并回显篡改消息后的验签结果）、
  `dh`（Diffie-Hellman 双方公钥与共享密钥）、`sha256`（UTF-8 文本的 64 位十六进制摘要）；不带 op 仍是原 modpow/rsa/rsa_keygen/ecc_add。
- `dynamics` 扩 3 个 op：`lorenz`（RK4 积分，给末状态与轨迹采样）、`poincare`（z 截面向上穿越，交点按线段插值而非取末状态）、
  `chaos`（最大 Lyapunov 与混沌判据）；不带 op 仍是原 lyapunov/bifurcation。结构缺陷同批修：原函数开头无条件解析 `map`，Lorenz 用不了。
- 修 3 处真缺陷：`dominance` 的 `rounds` 把最后空转的一轮也计入（报 4，实为 3 次消去）；
  `sde` 的 OU 分支忽略传入的 `longRate`（静默按 drift=0 漂移）；`lyapunov` 只写 `numeric` 而不给 `maxLyapunov`（与 `chaos` 不一致）。
- 实测锚点：SHA-256("abc") = ba7816bf…15ad 命中 NIST 向量；ECDSA 手算核验 s·k ≡ m+r·d (mod 19) 两侧同为 1；
  DH(p=23, g=5) 公钥 8/19、共享密钥 2；二叉树 1/5/50/500 步 → 12.1623 / 10.8059 / 10.4107 / 10.4466，单调收敛到 BS 10.4506；
  put-call 平价两侧同为 4.877058；VaR(95%) = 0.0164485 = z·sigma；call delta 0.63683、gamma 0.018762、vega 37.524；
  三人对称博弈 Shapley 各 1/3 且效率性成立；Nim [3,4,5] 异或为 2、制胜着法 3→1；鹰鸽博弈内部不动点 0.5；
  Lorenz 5000 步末状态 (8.8133, 12.9013, 20.9150)、z=27 截面穿越 69 次；logistic r=4 的 Lyapunov 0.6934 ≈ ln2，r=2.8 为 −0.2231 ≈ ln0.8。
- 接线：`kernelKeys` 补 19 个参数（17 个新键 + `dt`/`text` 补漏），`PARAMETER_SPEC` 补 17 条，
  并给 `steps`/`seed`/`x0`/`dt`/`confidence`/`initial` 补上 finance 与 dynamics 的用途；四项能力自述同步 op 清单。
- 测试：新增 `test-v3/r144-kernel-w18.mjs`（103 项全绿，含未知 op / 未知 sdeType / 未知 rateModel 必须报错）；
  `r126` 口径同步 ✓365 / ◐3 / ✗44、进入批次 15（W1–W18 共 229 项出列）。
### W17：信号与信息论（signalproc 扩 + info 扩，7 项子能力）

- `signalproc` 扩 3 个 op：`window`（hann/hamming/blackman/kaiser/rectangular，给权重、相干增益、ENBW）、
  `freqresp`（状态空间 a/b/c/d 在给定角频率点上的幅值/相位/dB、极点与稳定判据）、
  `pid`（Ziegler-Nichols 三档：classic / someovershoot / noovershoot，给 Kp/Ti/Td 与 Ki/Kd）；不带 op 仍是原三个。
  结构缺陷同批修：原函数第一行无条件解析 `signal`，window/freqresp/pid 即便传了参数也报缺参 —— 改为分支内按需解析。
- `info` 扩 4 个 op：`kl`（KL 散度，q 分量取 0 而 p 为正时明确报 DOMAIN_ERROR 而不是给 Infinity）、
  `hamming`（Hamming(7,4) 编码/译码，给 syndrome 与纠正位）、`huffman`（最优前缀码：码字/码长/平均码长/熵/冗余/Kraft 和）、
  `ratedistortion`（二元等概源 1−H(D)、高斯源 0.5·log2(sigma^2/D)）。
- 修一处语义陷阱：`huffman` 原用 `optimal` 表示「冗余为 0」，经典例会显示 false（Huffman 恒为最优前缀码）→
  拆成 `optimalPrefixCode`（恒 true）与 `zeroRedundancy`（冗余为 0 才 true）。
- 实测锚点：Hamming 数据 1011 → 码字 0110011，翻转第 3 位后 syndrome=3 并还原；
  Huffman 经典频率（45/13/12/16/9/5）平均码长 2.24、熵 2.21988、Kraft 和 1；KL(p||q)=0.207519；
  Hann 窗 n=4 的 ENBW 是 2 bin（n=256 时趋近 1.5，短窗离散 ENBW 不等于解析值）；
  一阶 1/(s+1) 在 omega=1 幅值 0.70711、相位 −45 度；ZN(Ku=2,Tu=4) → Kp 1.2 / Ti 2 / Td 0.5；二元源 R(0.1)=0.531004。
- 接线：`kernelKeys` 与 `PARAMETER_SPEC` 各补 12 / 11 个参数
  （windowName / windowParam / frequencies / d / ku / tu / qProbabilities / bits / symbols / freqs / distortion / sourceVar），
  `n` 与 `method` 的说明补上 window 点数与 pid 整定法的用途；两项能力自述同步 op 清单。
- 测试：新增 `test-v3/r143-kernel-w17.mjs`（51 项全绿，含未知 op、未知窗名、未知整定法必须报错）；
  `r126` 口径同步 ✓348 / ◐6 / ✗58（总数 412：Hamming 与 RS 码拆成两项后 +1）、进入批次 32。
### W16：拓扑、范畴与格论（homology / category / order 扩，operator / algebra / numberfield 顺带，23 项子能力）

- `homology` 扩 4 个 op：`simplicial`（单纯复形，给极大面自动算所有面与边界算子）、`cw`（只给各维胞腔个数，按维度反推 Betti 与 Euler 数）、
  `chain`（自定义边界矩阵，d_k 用列存顶点下标，做 F2 上的秩计算）、`persistent`（Rips 过滤 + F2 列约化，返回每条 bar 的 birth/death）；不带 op 仍是 Betti 数。
- `category` 扩 6 个 op：`verify`、`functor`（含 dom/cod 一致性逐条报错）、`natural`（自然性方块逐边验）、
  `limit`（积与余积）、`word`（双向 BFS 判同态词，返回最短距离）、`monad`（三律：单位律两条 + 结合律）；不带 op 仍是原范畴校验。
- `order` 扩 5 个 op：`lattice`（meet/join 全表 + 是否格、是否有界）、`distributive`（分配律，M3/N5 反例给具体三元组）、
  `boolean`（补元唯一性与原子数）、`galois`（伽罗瓦连接：单位/余单位成立 + 闭包核）、`verify`（偏序公理）；不带 op 仍是原偏序判定。
- `operator` 5 个 op：`hilbert`（Gram-Schmidt、秩、依赖下标、投影与残差）、`dual`（1/∞ 范数与其对偶范数）、
  `compact`（奇异值 + Fredholm 指标）、`banach`（谱半径与压缩判据）、`verify`（算子公理）。
- `algebra` 5 个 op：`ideal`（Groebner 基 + 是否单位理想）、`ideal_sum`、`ideal_intersection`、`ideal_product`、`ideal_member`（正规形是否为 0）。
- `numberfield` 扩 2 个 op：`local`（p-进赋值/绝对值/单位部分/p-进展开/剩余域阶）、`lfunction`（Dirichlet L 部分和 + Euler 积，主特征可对 ζ 表）。
- 修 6 个真缺陷，最隐蔽的三个：numpy `int64` 让 `json.dumps` 抛 TypeError，**整条内核连接当场断掉**（探针只收到 6/36 条）——
  `_json_safe` 末尾补 `.item()` 兜底；格的上下界比较方向写反（用下界里「所有元素都能到达 k」当成最大下界，实际是最小上界）；
  `natural` 的自然性方块方向写反（`target_compose[(eta_a, F(f))]` 应是 `(eta_a, G(f))`），正例能过、反例也过不了同一判据。
  另三项：monad 结合律的层级构造错（对 T(T(T(S))) 的比较写成了同层再取并）；`numberfield` 缺 op 白名单，新 op 传入时先撞 ARITY_MISMATCH；
  `ideal_sum`/`intersection`/`product` 强制要 `idealGenerators`，只传 `idealA` 会被判缺参。
- 实测锚点：环面链复形与 CW 都给出 Betti [1,2,1]、Euler 0；四面体边界 Betti [1,0,1]、f-向量 [4,6,4]；
  两点 Rips 过滤得 2 条 bar（1 条有限 death=1、1 条无限）；菱形格的 meet/join 表对角正确、M3 在分配律检验下给 6 组反例；
  p-进 5/8 在 p=5 的赋值 = +1、绝对值 0.2；Dirichlet L(s=2) 对 Catalan G = 0.9159655942 吻合到 7 位（部分和 0.9159655629）。
- 接线：`kernelKeys` 与 `PARAMETER_SPEC` 各补 31 个参数（`cells`/`boundaryMaps`/`maxDistance`/`poset*`/`fMap`/`gMap`/`functor*`/`target*`/`functors`/`components`/`diagram`/`wordA`/`wordB`/`maxWordLength`/`monadMap`/`vectors`/`dualVector`/`ideal*`/`member`/`rational`/`character`/`s`/`terms`/`seriesLength`/`localDegree`）；六项能力自述同步 op 清单。
- 测试：新增 `test-v3/r142-kernel-w16.mjs`（84 项全绿，含六个能力的未知 op 必须报 `unknown_subcommand`）；
  `r126` 口径同步 ✓341 / ◐7 / ✗63、进入批次 39；`docs/子能力穷举清单.md` 的 #15/#30/#31/#38/#41/#45/#55 共 23 项转 ✓。
### W15：表示论、李理论与微分几何（grouprep 扩 + lie 扩 + diffgeom 扩，18 项子能力）

- `grouprep` 扩 7 个 op：`characters`（S_n 的 Murnaghan-Nakayama 特征标表）、`decompose`（内积求不可约重数）、
  `tensor`（张量积分解）、`induced`（Frobenius 诱导）、`schur`（中心化子维数判不可约）、
  `polya`（Burnside 计数）、`algebraic`（Z_m 是否域 / 单位群阶 / 生成元 / 零因子）；不带 op 仍是置换群。
- `lie` 扩 5 个 op：`cartan`（Cartan 矩阵）、`roots`（A/B/C/D/G2 根系）、`weyl`（Weyl 群阶）、
  `expmap`（向量走 Rodrigues、矩阵走 expm）、`casimir`（su(2) 给 j 得 j(j+1)，任意生成元给 Sigma T^2 的本征值）。
- `diffgeom` 扩 5 个 op：`christoffel`、`geodesic`（测地线，RK45）、`manifold`（行列式/体积元/Ricci/Einstein）、
  `liederiv`（李括号与度量 Lie 导数，附 Killing 判据）、`forms`（外微分）、`tensorfield`（协变导数）；不带 op 仍是 2D Ricci。
- 修 3 个真缺陷：`check_safe` 只允许单字母标识符，导致度量 `sin(theta)^2` 全部被判非法符号 —— 现在带坐标白名单，
  只放行显式声明的坐标名（其余标识符仍拒）；`vector` 只出现在 `case 'system'` 分支却没进 `kernelKeys`，
  指数映射的向量被 dispatch 静默丢弃并报缺参；外微分文案用列表推导外泄的 `i`/`j` 拼接，恒输出 `dy ^ dy`。
- 另：`casimir` 在实反对称基下 Sigma T^2 = -2I（负定），补 `casimirMagnitude = |eigen|` 并在文案说明；
  `manifold` 的 Ricci (1,1) 张量经 `trigsimp` 化简后才是 `sin(theta)^2`。
- 实测锚点：S3 特征标表 [[1,1,1],[-1,0,2],[1,-1,1]] 且维数平方和 = 3! = 6；Weyl(D4) = 192、G2 根数 = 12；
  so(3) 绕 z 轴 90° 的指数映射 = [[0,-1,0],[1,0,0],[0,0,1]]（正交误差 0）；su(2) j=1/2 的 Casimir = 3/4；
  球面 Ricci = 2、赤道测地线弧长 = 1（theta 恒为 pi/2）。
- 接线：`kernelKeys` 与 `PARAMETER_SPEC` 各补 10 个参数（`symmetricOrder`/`parts`/`lambda`/`mu`/`j`/`velocity`/`vector`/`fieldX`/`fieldY`/`form`）；
  `capabilities` 里三项的参数与 op 清单同步。
- 测试：新增 `test-v3/r141-kernel-w15.mjs`（72 项全绿）；`r126` 计数同步 ✓318 / ◐16 / ✗77、进入批次 62；
  `docs/子能力穷举清单.md` 的 #3/#9/#23/#43/#44 共 18 项转 ✓。

### W14：生存、精算与可靠性（survival 扩 + actuarial 扩）

- survival 新增 4 个 op：`param`（weibull/exponential/lognormal/loglogistic 的删失 MLE，含 logLik/AIC/BIC/中位/均值）、
  `competing`（Aalen-Johansen 竞争风险，返回各原因累积发生率与 ΣCIF = 1-S 的恒等检查）、
  `replacement`（年龄更换最优策略，与「坏了再换」的单位成本对比）、`mtbf`（MTBF/可用度/R(t)）。
- actuarial 新增 2 个 op：`solvency`（正态近似 SCR 与覆盖率，文案声明不是监管口径）、
  `multistate`（P(t) = exp(Qt)，自动补 Q 的对角线并校验行和）。
- 修 3 个缺陷：未知 op 在参数校验之后才判 → 现在 op 白名单前置，拼错 op 直接报 unknown_subcommand；
  指数分布是单参数分布，原先要求 shape+scale 会把 0.1 当成 1（MTBF 算成 1 而非 10）→ 只认 shape；
  `INVALID_ARGUMENT` 未进错误码映射表 → 现在归 invalid_argument（此前落成 internal）。
- `param` 支持直接给 `shape`/`scale`（不拟合，logLik 按给定参数重算），此时 times 可省。
- 实测锚点：Weibull(2,3) 均值 3Γ(1.5)=2.65868、R(3)=exp(-1)=0.367879；竞争风险手算 CIF1=0.6111；
  年龄更换 t*=1.01096、单位成本 20.23 优于 37.61；99.5% 的 z=2.575829；Q 在 t=10 的占用概率 e^-0.2=0.818731。
- 接线：14 个新参数进 `kernelKeys` 与 `PARAMETER_SPEC`；`capabilities` 里 survival/actuarial 的参数与 op 清单同步。
- 测试：新增 `test-v3/r135-kernel-w14.mjs`（63 项全绿）；`r126` 口径同步 300/17/94、进入批次 80。

### W13：PDE 与积分方程数值（ode_num / fem / integral_eq 各扩 op，12 项子能力）

- `ode_num` 扩 4 个 op：`stiff`（Radau 隐式积分 + 数值 Jacobian 特征值算刚度比；单状态判不出时明说「不适用」，不硬给 `stiff=false`）、`events`（RK45 `dense_output` + 变号检测 + `brentq` 精化到 1e-12）、`bvp`（p*u'' + q*u' + r*u = f 的有限差分，Dirichlet/Neumann/Robin 三类边界，Neumann 用虚拟点法保持二阶）、`sl`（Sturm-Liouville 广义特征值 `eigh(A,B)`）；不带 op 仍是 RK45 初值问题。
- `fem` 扩 4 个 op：`mesh`（等比网格 `grading`）、`variational`（返回 K/M/F 与能量）、`error`（与 `exact` 比 L2/H1 并给收敛阶）、`adaptive`（按单元残差二分加密）；不带 op 仍是 1D 泊松线性元。
- `integral_eq` 扩 4 个 op：`fredholm_first`（SVD + Tikhonov/TSVD 正则化，秩亏时条件数报 `null` 而不是 `Infinity`）、`volterra`（下三角核）、`nystrom`（自定义 `quadWeights`，可与 `exact` 比误差）、`degenerate`（K = sum_k a_k(t) b_k(s) 化 k x k 系统）；不带 op 仍是 Fredholm 第二类。
- 修掉 9 个真缺陷，最隐蔽的两个：`_fem_grid` 把顶层 `left`/`right`（其实是 Dirichlet 边界值）当成区间端点，网格恒退化为 [0,0]；Neumann 左边界既用了一阶差分又把符号写反，且 `apply_boundary` 第三参传数值 `0.0` 被当 falsy 走进右边界分支。另把 `_ieq_degenerate` 的残差从恒 0 的假计算改成真残差（I - B^T W A）。
- 实测锚点：y' = -y 到 y=0.5 的时刻 ln2 = 0.693147；-u'' = 1 的中点 u = 1/8；左 Neumann 解析 (1-x^2)/2 逐点吻合；-u'' = lambda*u 的 lambda1 = 9.86879（pi^2 = 9.86960）；sin(pi*x) 的 FEM L2 收敛阶 2.02；Volterra 解 [1.5, 3.75, 7.125]；退化核解 [2, 2, 2]。
- 接线：`kernelKeys` 与 `PARAMETER_SPEC` 各补 16 个参数（`event`/`bvp`/`sl`/`mesh`/`coefficients`/`exact`/`rounds`/`grading`/`regLambda`/`regTol`/`quadWeights`/`basisA`/`basisB`/`modeCount`/`levelCount`/`baseNodes`）——漏一个就会被 dispatch 静默丢弃，参数根本到不了内核。
- 内核 `capabilities` 自述同步：三项的参数与 op 说明一并更新，否则「先查再用」会给出过期清单，AI 永远不知道新 op 存在。
- `test-v3/r134-kernel-w13.mjs` 59 项全绿；`r126` 计数同步 ✓294 / ◐17 / ✗100、进入批次 86；`docs/子能力穷举清单.md` 的 #14/#32/#39 共 12 项转 ✓。

### 内核能力查询即 help：能力表退出技能文档

- `{operation:"kernel", capability:"capabilities"}` 支持 `query`：按能力名 / 说明 / 领域子串过滤，返回 `{capabilities, total, query, expanded}`；省略 query 仍返回全部 72 项（向后兼容 r110/r111/r124）。
- 中文关键词靠别名表展开：`排队` → `queue`、`证明` → `prover`/`proof`/`proofcheck`、`滤波` → `kalman`、`实验设计` → `doe`、`生存` → `survival`/`cox` 等约 50 条；`expanded` 记录展开出的英文关键词，一眼看清为什么命中。
- `reference/kernel-capabilities.md` 由 9782 字符的能力参数表（71 行×3 列）改为 **1941 字符的查表指南**：怎么查、返回什么、两步走示例、降级语义、三组能力名单（只列名字）。参数一律现查——文档里的参数表必然过期，运行时才是唯一事实源。
- `SKILL.md` 的 kernel 小节改成「先查再用」：查 `capabilities?query=`，把返回的 `params` 抄进下一次调用；全文 14166 → 14214 字符。
- `test-v3/r140-kernel-help.mjs` 22 项：全量 72、英文/中文/无匹配三类查询、`expanded`、未知能力仍报 `unknown_subcommand`、`health` 回归、参考表 < 4000 字符且无参数表头、SKILL 仍讲 help。
- `test-v3/skill-sync.mjs` 增错误码排除集：`unknown_subcommand` 这类形状像 operation，实际是 `error.type` 的取值，不排除就会因为文档里提了一个错误码而红。39 项全绿。

### W12：一阶逻辑与证明搜索（`prover` 新能力，8 项子能力）

- 新增 `prover` 能力，4 个 op：`resolve`（归结反驳）、`model_check`（有限域穷举 + 反例）、`csp`（约束满足）、`counterexample`。
- 手写一阶逻辑前端，零新依赖：词法 → 解析（`iff` / `imp` 右结合 / `or` / `and` / 一元 / 原子）→ 消蕴含 → NNF → 绑定变量换名 → Skolem → 子句化 → 归结；含 MGU、因子化与上限（`maxSteps` 默认 64、`maxClauses` 200）。
- `csp` 挂在 `optimize` 的 `domains` / `cspConstraints` 入口（新增路由，不触碰 LP/QP 分支）。
- 三个真缺陷：① `forall x. P(x) -> Q(x)` 被解析成 `(forall x. P(x)) -> Q(x)`，量词作用域只到原子、x 变自由变量；② 前提与结论取反各自从 `sk1` 起编号，`exists x. P(x)` 的前提与 `~exists x. P(x)` 的结论拿到同一个 Skolem 常量，错误合一出假证明（改为共享计数器）；③ 前提自相矛盾时 `vacuous` 仍被判 `valid`。
- 超限改报 `RESOURCE_EXHAUSTED`（domain > 5、谓词元组 > 12）——「调用方范围太大」不该说成「无解」。
- 实测：苏格拉底三段论 `valid=true`、clauseCount=6，删掉前提即 `false`；排中律 / 全称例化 / 存在引入 / 变量换名均 `true`；`exists x. P(x) ⊬ forall x. P(x)`（步数 0）；K3 三色 `{a:0,b:1,c:2}`、K4 三色无解；前提矛盾 `vacuous=true` 且 `valid=false`。
- `test-v3/r139-kernel-w12.mjs` 32 项全绿（含 LP 分支不被 csp 吞掉、LP 无解仍报 `no_solution` 的回归守护）。

### 技能拆分：能力参考表独立成文件（摆脱 SKILL.md 的 15000 字符上限）

`SKILL.md` 是 AI 认识插件的入口，71 个内核能力的参数表挤在里面，已经顶到 15000 字符上限（14971）。技能本可以拆成多个文件——能力表本就属于「查表」而不是「流程」，分出去更清楚。

- 新增 `skills/world-deduction/reference/kernel-capabilities.md`（9782 字符）：调用约定 + 三组能力表（符号与代数 16 / 数值与统计 24 / 模型与结构 31 = 71），每行给参数与一句话说明。内容由内核 `kernel.capabilities` 导出后生成，不手抄；能力增删改后重跑生成脚本即可。
- `SKILL.md` 的 kernel 小节由「三行能力清单 + 四条要点」压成「怎么用 + 指路参考表」：该节 1234 → 734 字符，全文 14971 → 14166。
- `test-v3/skill-sync.mjs`：内容断言（operation 覆盖、能力名、helpTopic）改为扫**整个技能目录**（`skillCorpus` = `SKILL.md` + `reference/*.md`），格式与长度断言仍只看 `SKILL.md`——入口文档不该长成第二份 help。顺带把 `graph_alg` 补进能力排除集、修掉数组里 `'decomp',,` 的双逗号。
- `package.json` 的 `files` 已含整个 `skills` 目录，无需改动；`reference/` 只深一层，skill-sync 的「孤儿目录」检查不受影响。

### 修复：全量测试暴露的 7 项失败（内核 + 契约检查 + 覆盖表）

- `mcmc` 的 Metropolis-Hastings 缺 `import numpy as np`，任何 `mcmc` 调用都抛 `NameError`（r116 报「MCMC 恢复标准正态均值 undefined」）——补导入。
- `doe` 不带 `op` 时只认全因子：旧行为是「给了 `fraction` 就走部分因子」，`cap_doe` 分派写死 `op = args.get("op") or "full"` 把 `fraction` 吞了（r116 报「部分因子 8 次 :: 16」）——改为缺 `op` 时按参数推断：有 `fraction` 用 fraction，否则 full。
- `r124-kernel-contract`（能力契约四对齐）原实现只扫 `cap_*` 函数体、只认双引号，且看不到 `handlers = {"linear": _kalman_linear}` 这类字典分派，误报 2 条死声明、14 条隐藏参数。改为：建全函数表、单双引号都认、对「显式传 args 的调用」与「裸函数名引用」递归展开 4 层。同时补齐 CAPABILITIES 里实现真读却未声明的 32 个可选参数（`stats` 19 个、`number_theory` 4 个，其余 `combinatorics`/`complex`/`graph_alg`/`specfun`），并把 `seq`、`value` 接进 `kernelKeys` 与 `PARAMETER_SPEC`。现 18/18 全绿。
- `docs/56领域覆盖落账.md` 有 9 个内核能力一次未被认领（`timeseries`/`geometry`/`queue`/`optimal_control`/`decomp`/`transform`/`algebra`/`specfun`/`numethods`），且多行缺口仍写着「M/M/1 缺」「Sobol 指数缺」「变异函数拟合缺」「EKF/UKF 缺」等 W7–W11 已补的项。补齐认领并按实际重评：#15 未覆盖→薄弱 45%、#24 薄弱 17%→基本 55%、#25→基本 60%、#36 未覆盖→基本 70%、#37→基本 70%、#48/#50→完整 80%，四档计数 7/30/13/6 → **10/31/11/4**；r125 同步（20/20）。
- `r116` 的线性回归断言仍在读含截距的旧结构（`coefficients[1]`），实际返回 `coefficients`（不含截距）+ `intercept`——改断言为两者分别校验。
### W11：排队论、卡尔曼扩、MCMC 扩与系统辨识扩（queue 新能力 + kalman/mcmc/sysid 扩，19 项子能力）

- `queue` 新能力，7 个 op：`mm1` / `mmc` / `mg1` / `network`（Jackson 网络）/ `birth_death` / `little` / `priority`；返回 rho、L(length)、Lq(queueLength)、W(wait)、Wq(queueWait)、P0(idleProbability)、stateProbability。
- `kalman` 扩：`ekf` / `ukf` / `rts` / `particle`（原 `linear` 保留）。
- `mcmc` 扩：`gibbs` / `hmc` / `importance` / `rhat`（原 `metropolis` 保留）。
- `sysid` 扩：`armax` / `statespace` / `subspace`（原 `arx` / `symbolic` 保留）。
- 四处修复：内核缺 numpy 导入；N4SID 把投影误取成残差；UKF 默认 α=1e-3 使协方差病态（改 1.0 并加 lam 守卫，修后 UKF 与 EKF 在线性系统上终态逐位一致）；粒子滤波末 ESS<5% 粒子数时返回 notice 而不是静默给退化估计。
- 实测锚点：M/M/1 λ=2 μ=4 → L=1、W=0.5、π₃=0.0625；M/M/c c=2 → P0=0.2、Lq=1.06667、L=2.4；Jackson 两节点 → L=4/3；EKF 终态 6.364202937137223；RTS smoothed[0]=1.490172050389687；HMC sd=0.9915；R-hat<1.1；ARMAX 正弦输入 a=0.7 / b=0.5 / R²=1；状态空间辨识恢复极点 0.8/0.5；subspace 估计阶数 2。
- 进度：子能力 ✓ 255→274、◐ 23→22、✗ 133→115、进入 19 批 125→106。
- 守护：`test-v3/r138-kernel-w11.mjs`（59 项）——含缺参报 missing_params、未知 op 报 unknown_subcommand 的成对断言。

### W10：机器学习扩 op + 张量分解与压缩感知（ml 扩 + decomp 新能力，14 项子能力）

- `ml` 按 `op` 分派：linreg/logreg/kmeans（原有）+ pca、cv、ridge、lasso、gradient、autodiff、symbolic（W10 新增）。
  - pca：SVD 求主成分，返回 explainedVarianceRatio/cumulative/components/componentsFor95；只吃 `design`，不再要求 `labels`。
  - ridge：闭式解（截距不惩罚），λ=0 退化为普通最小二乘。
  - lasso：坐标下降，返回 coefficients/intercept/nonzero（索引）/nonzeroCount/penalty。
  - cv：k 折交叉验证，回归给 R²/RMSE、分类给准确率，返回 scores/mean/std。
  - gradient：sympy 求梯度 + 数值下降，返回 optimum/iterations/converged。
  - autodiff：前向模式 dual 数逐节点传播，同时算 sympy 符号导数并给 maxSymbolicDifference。
  - symbolic：候选族（常数/线性/二次/三次/幂律/指数）取 R² 最高者，返回 expression/form/candidates。
- 新能力 `decomp`：tucker（HOSVD）、rank（数值 CP 秩）、completion（加权 ALS 补全）、contract（einsum 收缩）、dictionary（OMP + 逐原子 SVD）、rip（抽样估计 δ）、recovery（OMP 实际误差 + √2−1 与 1/3 双充分条件）。
- 实测锚点：PCA 两簇共线 10 点第一主成分方差比 0.9988、95% 只需 1 个成分；Ridge λ=0 系数 2.02、λ=0.1 → 1.98039、λ=10 收缩到 1 以下；Lasso λ=0.02 非零 2 个、R²>0.99；4 折 CV 折外 R² 均值 1、sd 0；梯度下降 82 次收敛到 x=2、函数值 5.75e-20；autodiff 对 x²y+sin x 在 (2,3) 的梯度 [11.5839, 4]、与符号导数最大差 0；符号回归选中线性族、表达式 2 + 3*x0、R²=1；Tucker 秩 1 张量重建误差 0；数值秩单个外积 1、两个独立外积之和 2；补全缺失 2 项、已知项残差 0.0044、补齐值 2.000；contract `abc,ce->abe` 形状 [2,2,2]、范数 12.7083；RIP δ≈0.63；恢复相对残差 2.77e-16、支撑 {5,61}。
- 本轮修掉的四个缺陷：
  1. `pca` 走 `_ml_xy` 强制要 `labels`，PCA 与标签无关 → 改为单独取 `design`。
  2. `rip` 直接对未归一化的字典估 δ，列范数不为 1 时 δ 失真（实测乘子上界只有 0.457）→ 先按列归一化，零列报 DOMAIN_ERROR。
  3. `lasso` 只返回非零索引，调用方得自己数 → 补 `nonzeroCount`。
  4. `completion` 用固定步长梯度下降，初值不利时 3000 步只降 0.002（残差 10.247 → 10.247）→ 改为加权交替最小二乘（缺失项权重 0、已知位锚在真值），并对非有限解报 NO_CONVERGENCE。
- 接线：`dispatch.ts` 的 FALLBACK_CAPABILITIES 加 `decomp`、kernelKeys 补 folds/startPoint/ridgeLambda/ranks/maxRank/tolerance/tensorA/tensorB/modes/atoms/trials/delta；`tool.ts` 的 PARAMETER_SPEC 同步 12 个参数（`start` 已被区间起点占用，梯度起点用 `startPoint`）；`skill-sync` 的 KERNEL_CAPABILITIES 加 `decomp`。
- 进度：子能力已实现 241 → 255、部分 26 → 23、缺失 144 → 133、进入批次 139 → 125（W1–W10 已完成 119 项出列）。
- 守护：`test-v3/r137-kernel-w10.mjs` 54 项（含 ml/decomp 未知 op 成对断言）。

### W9：最优化与最优控制（optimize 扩 op + optimal_control 新能力，14 项子能力）

- `optimize` 按 `op` 分派：local/nonlinear/nlp（默认）、integer/milp/ip、global/de、pareto/multiobjective、scheduling/schedule/johnson、duality/dual/shadow、csp/constraint、convex/convexity。
  - integer：`scipy.optimize.milp`，返回 solution/integrality/mipGap/status。
  - global：`differential_evolution`（tol=1e-10、polish、maxiter=400）。
  - pareto：两目标精确权重网格、三目标以上 Dirichlet 抽样，返支配过滤后的 frontier。
  - scheduling：单机 SPT/EDD，两机 Johnson；machines 只收 1 或 2。
  - duality：`linprog(method="highs")`，影子价格取 `ineqlin.marginals`、约化成本取 `lower.marginals`。
- 新能力 `optimal_control`（6 op）：euler_lagrange(el/variational)、hamilton(canonical)、hjb(riccati)、dynamic_programming(dp/mdp)、mpc(model_predictive)、pontryagin(maximum_principle/pmp)。
  - `_oc_lagrangian` 的坑：symbolize 的 AST 白名单只放行单字母符号，`yp`/`ypp` 报 UNKNOWN_IDENTIFIER；用 `re.sub` 先换成占位单字母 V/W，解析后再 subs 回 Derivative。
- 实测锚点（探针 w9d_probe.py）：
  - integer：cost [3,2]、maximize、[[1,1],[1,3]]≤[4,6]、bounds 0..10 → solution [4,0]、目标 12。
  - global：Rastrigin 在 [-5,5]² → 0。
  - pareto：`x²+y²` 与 `(x-1)²+(y-1)²`、21 采样 → 21 点互不支配。
  - scheduling：[3,2,5,4] → SPT [2,1,4,3]、平均完成 7.5、makespan 14；dueDates [6,4,10,8] → EDD 总延迟 5。
  - duality：min 2x+3y、-x-y≤-4 → 原问题 8、对偶 8、间隙 0、影子价格 [-2]。
  - csp：x,y,z∈1..3 两两不等 → 6 解；a+b==3 且 a<=b → [(0,3),(1,2)]。
  - convex：`x²+2y²` → 凸、Hessian 特征值 [2,4]。
  - E-L：L=y′²−y² → y″+y=0、通解 C1·sin x+C2·cos x。
  - hamilton：p=2y′、H(y,p)=p²/4+y²。
  - hjb：a=0,b=1,q=1,r=1,ρ=0 → P=1、u*=−x、残差 0。
  - MDP：折扣 0.9 两状态 → values [10,10]、264 次迭代。
  - MPC：horizon 3、初值 1 → u0=−0.6153846、cost 1.6094675（与手算 Riccati P1=1.6 一致）。
  - pontryagin：协态方程 −2y(x)。
- 缺陷修复：
  - `_optimize_default` 补返回 `solution` 数组（原先只有 value 文本）。
  - `_optimize_csp` 的约束曾被静默吞掉：`sp.sympify("x != y")` 走 Python 结构比较恒真 → 新增 `_csp_relation`，在括号深度 0 扫 `!= == >= <= > <` 并显式构造 Ne/Eq/Ge/Le/Gt/Lt。
  - `constraints` 与 simulate 的 `constraints` 撞键 → CSP 参数改名 `cspConstraints`。
  - dispatch 的 kernel 分支原先丢弃内核内层 `notice`（如 MPC 被 uMax 截断的提示），现合并 innerNotice 与调用方 note。
- 进度：子能力 ✓ 227→241、◐ 28→26、✗ 156→144、进入 19 批 153→139。
- 测试：`test-v3/r136-kernel-w9.mjs` 54 项全绿（optimize 七 op + optimal_control 六 op + 未知 op 成对断言）。

### W8：敏感性与实验设计（sensitivity / doe / sobol 各扩 op，15 项子能力）

- `sensitivity` 改为按 `op` 分派：gradient（默认，原局部弹性 ∂y/∂x·x/y）、sobol（Saltelli 三联方差分解，返回一阶 / 总效应 / 二阶指数）、pce（多项式混沌，Legendre 基 + LHS 采样，返回 R² 与残差标准差）、gp（高斯过程代理，RBF 核，可选长度尺度与噪声）、mc（蒙特卡洛传播，给出 sd 与 95% 区间）；未知 op 报 NO_CAPABILITY 并列出可用值。
- `doe` 改为按 `op` 分派：full（默认，原全因子）、fraction（Hadamard 部分因子，报分辨度 III/IV/V 与混杂对）、rsm（中心复合设计，轴点 α=(2^f)^(1/4)）、doptimal（Fedorov 交换，最大化 log|X'X|）、blocking（区组划分）、analysis（主效应 / 交互 / 平方和分解）。
- `sobol` 扩 4 个 op：halton、lhs（拉丁超立方，每维恰好分层）、variance_reduction（控制变量法）、quality（卡方 + 游程检验）；不带 op 仍给原 Sobol 序列。
- PCE 实现要点：基函数按指数重数逐变量乘 √(2p+1)·P_p(2u−1)；样本量取 max(200, 10×项数) 且不低于 4·(degree+1)^dim；归一用样本方差；R² < 0.9 时明确提示「多项式基对强非线性只到投影近似，别当精确方差分解」。
- 实测锚点：Ishigami（三变量）Sobol 一阶 S1(x)=0.3135、S1(y)=0.4424、S1(z)≈0，总效应 ST(x)=0.5575、ST(z)=0.2436，二阶 S2(x,z)=0.2441（理论 0.3139 / 0.4424 / 0 / 0.2437）；PCE degree=6 对 Ishigami 给出 S1(x)=0.3140、R²=0.9844；多项式 1+2x+3y+4xy 的 PCE R²=1；GP 对 x²+y 在 (0.5,0.5) 预测 0.7500；LHS 32 点每维 32 层全填满；控制变量法估计 E[e^x] 方差 0.2436 → 0.00395（降 98.4%）；2^4 部分因子 8 次运行分辨度 III；2 因子 RSM 轴点 α=√2、9 次运行、|X'X|=32768；D-最优从 8 候选选 5 点 log|X'X|=4.5643；2 因子 2 区组每块 2 次；2×2 析因响应 [1,5,3,9] 的主效应 ±5 与 ±3、交互 ±1。
- 记录一处实现陷阱：`degree` 曾在 dispatch 的别名表里被改写成 `order`，导致 PCE 永远收不到阶数（degree=6 与 3 结果相同）；别名表现在只保留 expression→expr、variable→var。
- 子能力清单进度：✓ 212 → 227，◐ 30 → 28，✗ 169 → 156；进入批次 168 → 153。
- 守护：test-v3/r134-kernel-w8.mjs（38 项，含三个能力未知 op 必须报 unknown_subcommand、PCE 对超越函数必须自报低 R²）。
- `capabilities` 里 sensitivity / doe / sobol 的 params 与 desc 补齐 op 取值（此前只写旧参数，AI 查不到新 op）。

### 另修：agent/pre-step 提醒消息缺 id/source 导致宿主崩溃

- 现象：某些轮次宿主抛 `Cannot read properties of undefined (reading 'kind')` 而崩溃。
- 根因：`src/index.ts` 的 pre-step 钩子往 `decision.messages` 追加裸 `{ role: 'system', content: 字符串 }`，没有 `id`、没有 `source`；宿主下游按普通消息处理它 —— session-reference 读 `message.source.kind`、mailbox 对 `content` 做 flatMap，两者都抛 TypeError。
- 修法：提醒消息改为 `{ id: randomUUID(), role: 'system', content: [{ type: 'text', text }], source: { kind: 'system' } }`。
- 守护：test-v3/r135-reminder-message.mjs（17 项：该注入时注入且结构完整；简单算术、本会话已用过插件、kind 非 enter、空消息四种情况都不注入；每会话上限 3 次；冷却期内不重复）。

### W7：计算几何与地统计（geometry 新 6 op + kriging 扩 4 op，10 项子能力）

- 新增内核能力 `geometry`：hull（凸包，2D 用鞋带公式给面积、按顶点序给周长）、delaunay（三角剖分，三角形数与总面积）、voronoi（有限单元数与面积，同时报无界单元数）、intersect（凸多边形裁剪，Sutherland–Hodgman）、locate（点定位，边界算内，支持多边形集合）、segments（线段求交，返回交点与两侧参数，平行单独标记）；未知 op 报 NO_CAPABILITY。
- `kriging` 扩 4 个 op：variogram（实验半方差按 lag 等宽分箱 + 四类模型拟合）、universal（趋势 [1,x,y]，返回 trendTerm / trendMultipliers / weights / variance）、moran（反距离或 binary 权重，Cliff & Ord 随机化方差 + z + p）、covariance（C(h) = sill − (γ − nugget)，默认 lag 取 [0, range/2, range]）。
- 实测锚点：5 点正方形凸包 4 顶点、面积 4、周长 8；正方形 Delaunay 2 个三角形、总面积 1；中心点 Voronoi 有限单元 1 个、面积 0.5、无界单元 4 个；两正方形相交面积 1；线段 (0,0)-(2,2) 与 (0,2)-(2,0) 交于 [1,1]、参数 [0.5,0.5]；平面 z = x+2y 的泛克里金预测 1.5；共线三点 Moran I = -0.3（期望 -0.5，z = 1.414，p = 0.1573）；球状模型 sill=2、range=1 在 lag [0,0.5,1] 的协方差 [2,0.625,0]。
- 两处口径纠正：① Moran 的 S0 按 6 个有向权重算得 5（不是先前误记的 3），I 随之由 -0.5 更正为 -0.3；② 泛克里金原返回键 `trendCoefficients` 会被读成趋势系数，但实测常数项是 0.1117 而非 0，改名 `trendMultipliers` 并新增 `trendTerm` 说明趋势基。
- 子能力清单进度：✓ 202 → 212，◐ 31 → 30，✗ 178 → 169；进入批次 178 → 168。
- 守护：test-v3/r133-kernel-w7.mjs（40 项，含未知 op 必须报 unknown_subcommand、Moran 全同值必须报错）。
- SKILL 能力表补回此前漏列的 `logic` 与新增的 `geometry`，能力数 64/66 两处过期写法统一为 68（表格实测 68 个、无缺无多）。
### W6：复分析与变换（complex 扩 5 op + transform 新，11 项子能力）

- `complex` 重写为按 op 分派：residue（默认，原行为）、analytic（ζ/Γ 解析延拓）、conformal（Möbius 四系数 + 取值点）、contour（路径参数化围道积分）、singularity（可去 / 极点 k 阶 / 本性）、laurent（洛朗展开）；未知 op 报 NO_CAPABILITY，不再静默当留数。
- 新增内核能力 `transform`：laplace / ilaplace / fourier / ifourier / ztrans / conv_radius（按最近孤立奇点给收敛半径）。
- `integrate` 加 op=multi（`bounds` 逐层积分）；`combinatorics` 加 inclusion（容斥原理）与 genfun（由数列前若干项猜有理生成函数）；`logic` 加 simplify（给 DNF 与 CNF）。
- 实测锚点：Möbius [1,-i,1,i] 把 2i 映到 1/3（|w|=1/3，ad-bc=2i）；∮_{|z|=1} dz/z = 2πi；sin(z)/z 在 0 可去、exp(1/z) 本性、1/(z(z-1)^2) 二阶极点；ζ(-1) = -1/12；L{e^{-t}} = 1/(s+1)；F{e^{-x²}} = √π e^{-π²k²}；Z{1} = z/(z-1)、Z{n} = z/(z-1)²；1/(1-x) 收敛半径 1；∫₀¹∫₀ˣ xy dy dx = 1/8；三集合并集 9-5+1 = 5。
- 子能力清单进度：✓ 191 → 202，◐ 34 → 31，✗ 186 → 178；进入批次 189 → 178。
- 守护：test-v3/r132-kernel-w6.mjs（37 项）。
- 另修三个真实缺陷：① 内核输出 Infinity/NaN 时 `json.dumps` 写裸 `Infinity`，JS 的 `JSON.parse` 不接受 → 整条响应被丢弃、调用方只能等 30 s 超时（现在统一 `_json_safe` + `allow_nan=False`）；② 复值围道积分原先把实部当 `numeric`，2πi 被报成 0；③ 内核不可用时多重积分回退成单变量积分，给出看起来对的错答案（现在 op=multi 或有 bounds 时不回退）。
### W5：统计与计量补全（stats 扩 8 op + timeseries 新，15 项子能力）

- `stats` 扩 8 个 op：anova（单因素方差分析）、ci（t 均值区间 / Wilson 比例区间）、power（t 检验与比例功效，可反解所需样本量）、p_adjust（bonferroni / holm / bh）、bootstrap（percentile + basic 区间）、bayes（Beta 与正态共轭更新）、mest（Huber IRLS）、loess（三次权局部线性）。
- 新增内核能力 `timeseries`：arima（Yule-Walker AR(p)：phi、sigma2、AIC、ACF、向前预测、平稳性）与 diffeq（sympy rsolve 解常系数差分方程，初值读 `y0`）。
- `econometrics` 扩 4 个 op：random_effects（Swamy-Arora）、gmm（两步有效 GMM，返回 J 统计量）、discrete（logit / probit 极大似然与边际效应）、dynamic_panel（一阶差分 IV）；未知 op 不再静默走固定效应。
- 实测锚点：三组 1..9 → F(2,6)=27、p=0.001；[1,2,3,4,5] 的 t 区间 [1.0368, 4.9632]；0.5/100 的 Wilson 区间 [0.4038, 0.5962]；d=0.5 需每组 34 人达 0.8 功效；y(n+1)=2y(n)+1、y0=0 → `2**n - 1`；恰好识别 GMM 斜率 1.9945（≈ 2SLS）。
- 子能力清单进度：✓ 176 → 191，◐ 36 → 34，✗ 199 → 186；进入批次 204 → 189。
- 守护：test-v3/r131-kernel-w5.mjs（48 项）。
- 另修接线漏洞：`y0` 不在 kernel 参数白名单，差分方程初值被静默丢弃；已补入 kernelKeys。

### W4：图论补全（graph_alg 扩 8 项子能力）

- `graph_alg` 新增 8 个 op：shortest（Dijkstra 最短路 + 路径回溯）、components（弱连通分量）、mst（最小生成树，不连通时给生成森林）、coloring（DSatur 贪心着色）、centrality（度/接近/中介，Brandes 未加权无向）、toposort（Kahn；自环报 DOMAIN_ERROR、有环报 NO_SOLUTION）、articulation（Tarjan 割点与桥）、isomorphic（度序列剪枝 + 回溯，≤10 阶）。
- 覆盖 56 领域 #11 图论八项缺口；graph_alg 分支数增至 10 个（matching / flow / shortest / components / mst / coloring / centrality / toposort / articulation / isomorphic）。
- 实测锚点：五点链 0→4 权重和 5；两簇加孤立点 3 个分量 [3,2,1]；三角形 MST 总权重 3（取 1 + 2）；K3 色数 3、C4 色数 2；星形图中心度 3 / 中介 3 / 接近 1；路径 0-1-2 割点 [1]、桥 2 条；P3 与重标号同构、与 K3 不同构。
- 子能力清单进度：✓ 168 → 176，◐ 37 → 36，✗ 206 → 199；进入批次 212 → 204。
- 守护：test-v3/r130-kernel-w4.mjs（31 项）。
### W3：数值分析基础（numethods，11 项子能力）

- 新增内核能力 `numethods`（scipy）：qr / lu / cholesky / cond / sparse / interp / spline / integrate / diff / convorder / iterative / richardson。
- 覆盖 56 领域 #6 线性代数 4 项（QR、LU/Cholesky、条件数、稀疏）与 #7 数值分析 7 项（Lagrange/Newton 插值、三次样条/PCHIP、数值积分、数值微分、误差与收敛阶、迭代法、Richardson 外推）。
- 实测锚点：QR 正交性 4.4e-16、∫₀¹x² = 1/3（Romberg/Simpson/Gauss 三法一致）、sin′(0) 误差 < 1e-16、误差 ∝ h² → p = 2、三点插值 0.25、自然样条 0.3125、Jacobi 解 [1/11, 7/11]。
- 两个 scipy 1.17 的坑：`fixed_quad` 返回失真值（∫₀¹x² 给 0.0022）→ 改用 `leggauss` 自写 Gauss-Legendre；`lambdify` 结果先转 float 会丢虚部，复步法求导恒为 0 → 保留复数再取 imag。
- 守护：test-v3/r129-kernel-w3.mjs（33 项）。

### W1–W2：代数核心与数论/特殊函数（21 项子能力已落地）

**做了什么**

- 新内核能力 `algebra`：factor / gcd / lcm / apart / resultant / discriminant / ratroots / ineq / poly_add / poly_mul / poly_div / poly_mod / param_solve——覆盖 W1 十项，`test-v3/r127-kernel-w1.mjs` 20 项守护。
- `number_theory` 扩 7 个 op：crt / contfrac / legendre / jacobi / primroot / dlog / diophantine；新增能力 `specfun`：zeta / hyper / elliptic_k / elliptic_f / lambertw——覆盖 W2 十一项，`test-v3/r128-kernel-w2.mjs` 29 项守护。
- 修既有缺陷：内核返回的 `NO_SOLUTION` 没进 `CODE_TO_TYPE`，被归成 `internal`；现映射为 `no_solution`（dlog、diophantine 会用到）。
- 子能力清单进度：✓ 136 → 157，◐ 41 → 38，✗ 234 → 216；进入批次 244 → 223。

**验证锚点**：factor(x^2-1)=(x-1)(x+1)；gcd(x^2-1,x-1)=x-1；apart(1/(x^2-1)) 拆两项；CRT([3,5],[2,3])=8；zeta(2)=π²/6=1.644934；elliptic_k(1/2)=1.854075；lambertw(1)=0.567143；primroot(6)=5（6=2·3 有原根）。

**子能力穷举与 19 批工作流：56 个领域拆到 411 个二级子能力。**

### 为什么

`docs/56领域覆盖落账.md` 回答的是「每个领域现在到哪一档」，但不回答「还差哪些、先做哪个、做完拿什么验」。
要排期，就得把领域拆到「一个函数能交付」的粒度，并给每批一个可复现锚点，否则做完也没法证明做对了。

### 做了什么

- 新增 `docs/子能力穷举清单.md`：56 个一级领域 → **411 个二级子能力**，逐项标 ✓/◐/✗ 与所属批次；
  实测 **已实现 136 / 部分实现 41 / 缺失 234**（口径与覆盖水分审计一致：有独立入口且实测过锚点才记 ✓）。
- 排成 **19 批工作流**：每批 = 一个新增或扩展的内核能力（如 W1 → 新 `algebra`、W4 → 扩 `graph_alg`、
  W8 → 扩 `sensitivity`/`doe`），每批带 2–3 个可复现锚点（CRT=8、zeta(2)=pi^2/6、Ishigami S1=0.3139、
  M/M/1 的 L=1/W=0.5、S3 特征标表、环面 Betti [1,2,1]、Hamming(7,4) 纠错等）。
  进入批次 **244 项**（部分实现 40 + 缺失 204）。
- 两档不进批次：**需外部库 20 项**（z3 / skfem / pywt / networkx / Macaulay2 / cryptography）、
  **明确不做 10 项**（可视化 5 项 + 相图 + Mandelbrot/Julia + Riemann 面 + 交互式证明 + Lean/Coq 接口）。
- 新增 `test-v3/r126-subsidy-list.mjs`：26 项静态守护（56 行齐全、编号连续、三列合计 411/136/41/234、
  口径表与表格一致、状态标记只取三种、19 批 W1..W19 齐全且合计 244、无批号项 = 总数 − 批次、锚点非空）。

### 19 批一览

W1 代数核心 10 / W2 数论与特殊函数 11 / W3 数值分析基础 11 / W4 图论 8 / W5 统计与计量 15 /
W6 复分析与变换 11 / W7 计算几何与地统计 10 / W8 敏感性与实验设计 15 / W9 最优化与最优控制 14 /
W10 机器学习与张量 14 / W11 排队、滤波与系统辨识 19 / W12 一阶逻辑与证明搜索 8 /
W13 PDE 与积分方程数值 12 / W14 生存、精算与可靠性 6 / W15 表示论与李理论 18 /
W16 拓扑、范畴与格论 23 / W17 信号与信息论 7 / W18 博弈、金融与密码 17 / W19 其余小项 15。

**覆盖水分审计：56 领域真实实现度 53.0%，档位口径改为项级。**

### 为什么

此前 `docs/56领域覆盖落账.md` 按「该领域有没有一个能跑的入口」判档，只要挂上一个内核能力就算「部分」，
于是「有名字」被当成「有能力」：图论只做匹配与网络流也算「部分」，表示论只算群的阶也算「部分」，
敏感性只做单点弹性——而方案要的是 Sobol 指数——同样算「部分」。用户问「到底有多少水分」，逐项实测后确认偏乐观。

### 改了什么

- 新增 `docs/覆盖水分审计.md`：把附录 B「关键能力」列拆成 **201 项**，逐项判 ✓/◐/✗，
  真实实现 **106.5 / 201 = 53.0%**；给出 56 行逐域明细与四类结构性问题。
- `docs/56领域覆盖落账.md`：档位从三档（完整/部分/未覆盖）改为**四档**（完整 ≥80% / 基本 50–79% /
  薄弱 1–49% / 未覆盖 0%），并新增「实现度」列；计数从 11/43/2 改为 **7/30/13/6**。
- `test-v3/r125-coverage-doc.mjs`：断言四档计数，解析「实现度」列并断言「百分比与档位自洽」（原 17 项 → 20 项）。

### 关键结论（不粉饰）

- **6 个领域一项关键能力都没有**：#15 计算几何与拓扑、#19 可视化、#36 不确定性与敏感性、
  #40 复分析（系统）、#44 表示论、#54 同调代数。
- 方案标 L1（最基础）的三个领域反而薄：#3 代数 30%（无因式分解、无多项式 GCD）、#11 图论 42%
  （无最短路/着色/中心性）、#19 可视化 0%。
- 原「完整」11 个领域项级实现度 58%–90%，**没有一个 100%**；真正 100% 的只有 #16 信号处理与
  #26 密码学，而方案里这两个都是 L2。
- **未知 `op` 被静默忽略**是最危险的水分：`complex` 传 `op:'conformal'` 返回留数结果、
  `topology` 传未知 `action` 返回动作清单——调用方写错功能名会拿到「看起来正常的别的答案」，
  这比缺功能更难发现。42 个单功能能力根本不读 `op`，有 op 的 20 个里多数没有未知分支兜底。

**内核 M12：六项经典算法补齐（图算法 / 二次规划 / Sobol / 小波 / Cox / 2D 有限元）。**

### 为什么

覆盖表第三节把「匹配与网络流、二次规划、2D PDE、Cox、Sobol、小波」列为「缺失的经典算法」。
这批都不需要新依赖（scipy 1.17 已带 maximum_flow / maximum_bipartite_matching / qmc / SLSQP），
是「装库即可」的缺口里最该先补的一批。

### 改了什么

- 内核新增 6 个能力（56 → 62）：`graph_alg`（二分图匹配 / 最大流）、`qp`（SLSQP 二次规划）、
  `sobol`（qmc 低差异序列 + 星差）、`wavelet`（自研正交 Haar，无 pywt）、
  `cox`（Breslow 部分似然 + Newton）、`fem2d`（单位正方形 Q1，稀疏组装 + spsolve）。
- `src/dispatch.ts`：`kernelKeys` 放行 12 个新参数（sourceNode / sinkNode / hessian / linear / ineq /
  ineqB / lower / dimension / scramble / level / covariates / gridN）；`FALLBACK_CAPABILITIES` 增至 62。
- `src/tool.ts`：`PARAMETER_SPEC` 同步登记这 12 个参数，避免「认不出来的参数」告警。
- `skills/world-deduction/SKILL.md`：能力表补 6 名、总数改 62（仍在 15000 字符内）。
- `docs/56领域覆盖落账.md`：11 / 13 / 14 / 16 / 29 / 32 / 33 七个领域补能力名与实测锚点，缺口列同步收窄。

### 验证

- `test-v3/r126-kernel-m12.mjs`（28 项）：匹配数 3 与 Hall 失败 1、最大流 5、QP 无约束 [1,2] / -5 与
  约束 [0,1] / -3、Sobol 首两点 (0,0) / (0.5,0.5)、Haar 一层 [7.0711, 15.5563] / -1.4142、
  Cox β=0.481211825（与手推 u²-u-1=0 一致、协变量翻转精确变号）、2D 泊松 gridN=16 误差 <1% 且随网格收敛。

**56 领域覆盖落账：一张可被测试守护的承诺表。**

### 为什么

「56 个数学领域到底覆盖了多少」此前只散落在对话与内核能力表里：能力表能说明「有什么」，
说不清「某个领域缺什么、缺的部分算不算致命」。没有一张落账表，补能力的顺序靠感觉，
对外也说不清哪一档是承诺、哪一档只是尽力。

### 改了什么

- 新增 `docs/56领域覆盖落账.md`：按方案附录 B 的 56 项一级领域逐条给出
  内核能力、内置层、覆盖档位（完整 11 / 部分 43 / 未覆盖 2）、已验锚点、具体缺口；
  另含缺口七类聚类与维护约定。
- 新增 `test-v3/r125-coverage-doc.mjs`（17 项，纯静态、毫秒级）：56 行齐全、编号连续、
  三档计数与开头口径一致、表里的能力名都真实存在、每个内核能力至少被一个领域认领、
  锚点列不许写「待补/理论上」。改内核能力却忘改表会变红。
- `AGENTS.md` 文档索引加一行指向该表。

### 已知

- 「完整」只表示**核心问题类型**都有实现且有锚点，边缘缺口仍列在表中（如超几何、差分方程逐年表）。
- 仍有 11 个领域依赖 Macaulay2 / Singular / Lean 级系统，当前零新依赖约束下不承诺，已在第三节说明。

**内核契约一致性：参数名四处对齐，新增 r124 守护。**

### 为什么

一个内核能力的参数名有四个事实源：CAPABILITIES 的 `params`（AI 唯一查得到的地方）、`cap_*` 里真正 `args.get` 的键、
dispatch 的 `kernelKeys` 白名单、tool 的 `PARAMETER_SPEC`。改名时只改实现、漏改声明，后果是**静默**的：
AI 按声明传参，键不在白名单就被丢掉，回落默认值，输出看着正常但其实是另一组参数算出来的；测试也仍然绿。

### 改了什么

- 修正 8 处声明错名（实现早已用新名，只有声明停在旧名）：`kriging` samplePoints/queryPoint、
  `logic` varCount、`lqr` qMatrix/rMatrix、`ml` design/labels、`crypto` point1/point2、
  `complex` atPoint、`econometrics` labels/design、`info` probabilities。
- 删 4 处死声明（声明了但实现从不读）：`stats.ci`、`integral_eq.nodes`、`mcmc.var`、`proof.variables`。
- `kernelKeys` 白名单：删 `doeLevels`（doe 一直读 `levels`），补 `levels`/`steps`/`iterations`/`bandwidth`
  ——后四个此前会被静默丢弃。
- `PARAMETER_SPEC` 新增 `bandwidth`/`iterations`/`order`/`var`；`atPoint` 由 number 改为 json
  （内核要的是表达式文本，`"0"` 与 `0` 都要收）。
- 新增 `test-v3/r124-kernel-contract.mjs`（18 项）：能力表解析完整性、cap_ 实现齐全、死声明为 0、
  隐藏参数只剩 `econometrics.x` 旧名兜底、白名单与 schema 全覆盖、运行期清单与静态表一致、
  8 个曾错名的参数名闭环回归、多余参数被忽略而不是报错。

**内核分发改为源码 + 环境自检（放弃 exe）。**

### 为什么放弃单文件

PyInstaller --onefile 打得出来（60.1 MB），但产物运行不稳定：同一个 exe 在某些目录能建临时目录、
在 C:\Windows\Temp 与默认 TEMP 下直接报 [PYI-…:ERROR] Could not create temporary directory，
而这些目录本身可写（.NET 建目录、写文件都成功）。判定是安全软件间歇拦截 onefile 的解压执行。
用户结论明确：不使用 exe 格式，会被杀毒软件禁止。

### 改了什么

- 删掉 scripts/build-kernel.mjs 与客户端里「kernel/dist 可执行文件优先」的分支；
  resolveKernelLaunch() 只返回 python + 内核脚本，LOCALMATH_PYTHON 仍可覆盖解释器；
- 新增 scripts/setup-kernel.mjs（npm run kernel:setup）：一次探测 Python 版本与 numpy/scipy/sympy，
  再直接给内核发一条 health 验证握手；缺什么打印可执行的安装命令，--json 给机器读；
- 契约版本握手落到 dispatch：首次取能力清单时比对主版本，不兼容只提示一次，health 尾部标注兼容性；
- 守护测试 r123-kernel-setup.mjs（19 项）替代原打包测试；docs/双体架构设计.md 第五节改写为定案与实测证据。

**测试调度：重负载套件独占跑，失败带输出尾部。**

### 为什么改

并行六路跑全量时，r66-final 的「stats 100 万点 ≤4s」失败，单独跑该套却 16 项全绿——
断言的是绝对毫秒阈值，与 r79-perf-units（自身约 42 s）等重负载同池时 CPU 被抢占。
报告 failures[] 当时只有套件名，定位得靠重跑。

### 改了什么

- scripts/test-report.mjs：名字含 perf / stress / final 的套件（r66-final、r74-stress、r77-stress2、r79-perf-units、r122-kernel-stress）先逐个串行独占，其余六路并发；
- 失败套件的输出末尾 14 行写入 suites[].tail，失败原因可直接读；
- docs/开发踩坑预防表.md 新增 6.12 记这一条。

**内核链路压测：修掉三个真缺陷，26 项压测全绿。**

### 修掉的三个缺陷

| 现象 | 根因 | 修法 |
|---|---|---|
| 一次超时后，后面每次调用排队 16–19 s | 超时只 reject，Python 子进程仍在算；单线程 stdio 循环无法取消 | 超时即 resetChild（kill + 清缓冲），主动重启不计入失败计数；5 s 冷却防重启风暴 |
| 120×120 求逆只返回 407 字符、含省略号 | np.array2string 默认 threshold=1000 | 全部 10 处输出改 threshold=np.inf；inv 补 shape |
| 3000 项连加报 INTERNAL_ERROR | CPython 解析器 C 层递归边界（约 2900 层） | 先接 RecursionError → PARSE_ERROR，hint 给出可操作量级与拆解建议 |

### 压测覆盖（26 项断言，全绿）

冷启动 567–894 ms；串行 200 次 p50 13.5 ms；并发 24 路无串号；错误风暴 100 次后仍可用；中文参数往返不乱码；2000 项放行 / 3000 项明确拒绝；大矩阵结果完整；超时后轻量调用 74–187 ms；强杀与 shutdown 后均自动重启；无 Python 时无回退能力报 unavailable、有回退能力正常降级。

### 测试

r122-kernel-stress.mjs（22 项）把上述稳定项固化为守护套件。

**补上模块间路由与耦合层：域分诊、双解互验、显式 DAG 编排。**

### 新增 operation：`route` / `verify` / `pipeline`

| operation | 做什么 | 依据 |
|---|---|---|
| `route` | AST 特征 → 计算域（units/logic/linear_algebra/exact_arith/rat_poly/int_poly/symbolic/numeric/complex/fallback）+ 系数类型路径 + 符号引擎建议；能力名写错给编辑距离最近的三个 | 方案 §3.3 四类路由器 |
| `verify` | 符号解与数值解按量级分级容差互验，返回 pass / fail / unverifiable | 方案 §3.4.4 融合校验 |
| `pipeline` | `workflow:[{as,op,args,needs}]`，`{{步骤.字段}}` 引用前序输出，自动拓扑排序与环检测 | 方案 §3.6 显式 DAG |

### 分级容差（`verify` 的判据）

| 量级 | 判据 |
|---|---|
| O(1) | abs 1e-10、rel 1e-9 |
| > 1e6 | 只看 rel 1e-12 |
| < 1e-8 | 只看 abs 1e-15 |
| 含奇异点/振荡 | 判「不可互验」，跳过而不误报 |
| 条件数 > 1e8 | 放宽 rel 1e-6，并在 warnings 说明 |

`ok` 的语义是「未发现不一致」——跳过互验返回 `true`，不是 `false`。
校验不通过也不篡改结果：符号解为主值、数值解留作 alt。

### 修掉的三处问题

- `planPipeline` 原先把「依赖声明顺序的上一步」当默认依赖，遇到 `needs` 指向后声明步骤时会造出假环；改为只在显式 `needs` 或参数引用时建边，无依赖步骤退回声明顺序。
- `verifyPair` 三处「不可互验」返回 `ok:false`，调用方会当失败处理；统一改 `ok:true`。
- `pipeline` 的 hint 写着「每步可写内核能力名」但实际不成立（报 unknown_subcommand）；已补回退，`op:"integrate"` 现在等价于 `kernel` + `capability:"integrate"`。

### 测试

`r119-routing.mjs`（56 项）、`r120-coupling.mjs`（45 项）、`r121-pipeline.mjs`（23 项）。

---

**内核补上代数数域，56 个数学领域全部落地。**

**内核补上代数数域，56 个数学领域全部落地。**

### 新增内核能力：`numberfield`

五个 op，全部有独立锚点守护（`test-v3/r118-kernel-numberfield.mjs`，24 项）：

| op | 做什么 | 锚点 |
|---|---|---|
| `invariants` | 域判别式 + 整数环基 | Q(√5) 判别式 5、基 `[[2,0],[1,1]]/2`；x³−x−1 为 −23 |
| `factor_prime` | 素理想分解（惰性/分歧/分裂） | `(2)` 惰性 f=2、`(5)=P²` 分歧、`(11)` 完全分裂 |
| `pell` | Pell 方程最小正整数解 | x²−5y²=1 → (9,4)；x²−2y²=1 → (3,2) |
| `class_number` | 虚二次域类数 | h(−20)=2、h(−23)=3 |
| `units` | 基本单位 / 单位群阶数 | Q(√5) → (3+√5)/2；Q(√2) → 3+2√2；Q(√−1) → 4 个 |

### 为什么这么做

先查了开源（项目硬规则）：SageMath 2–3 GB 且 Windows 无原生，PARI 需自行编译 libpari，
两者都与「插件随装随用」的定位冲突。sympy 已能提供整数环基、素理想分解与连分数，
只差 Pell 最小解与类数两块，自研约半天、零新依赖。选型记录见
[docs/双体架构设计.md](docs/双体架构设计.md)。

### 明确不做

实二次域的类数需要不定二次形式约化，本轮**不实现**并明确报错——
给近似值等于说谎。

## [3.2.2] — 2026-11-27

**能力体检 + 补上最后 4 条无法求值的公式。**

### 体检做了什么

对 64 个 operation 与 859 条公式做全量探测：

| 项 | 结果 |
|---|---|
| 64 个 operation | 全部能进实现（失败都是「缺参数」，不是「功能不存在」） |
| 859 条公式可求值 | 157 条（有默认参数的那部分） |
| 157 条可疑结果 | **0 条**（无 NaN/Infinity/极端值） |
| 不可执行公式 | **4 条** ← 唯一真空白 |

### 补上：4 条数组型公式

`gini` / `hhi` / `shannon_entropy` / `simpson_diversity` 此前标 `executable: false`，
理由是「表达式含 Σᵢ、log_base 这类排版符号，mathjs 解析不了」。
但它们都是**数组求和型**，数学定义完全明确——属于「能算却没算」。

新增 `src/features/formulas/array-formulas.ts`，按定义实现：

| 公式 | 算法 |
|---|---|
| `hhi` | Σ sᵢ² |
| `shannon_entropy` | -Σ pᵢ·log_base(pᵢ)（pᵢ=0 按极限取 0） |
| `simpson_diversity` | 1 - Σ pᵢ² |
| `gini` | 梯形近似 `1 - (1/n)·Σ(yᵢ + yᵢ₋₁)`，支持原始份额自动转累计 |

### 为什么抽成共享模块

求值有**两条独立路径**（`evaluate.ts` 的 `evaluateFormula` 与 `function.ts` 的 `compileFormula().call()`）。
本项目踩过「只修一条显示路径」的坑（v3.2.1），所以算法放一处，两边共用。

### 测试

- 新增 `r101-array-formulas` **11 项**：用**定义性质**断言而非背数值——
  基尼「完全平均→0 / 完全集中→接近 1 / 越不均越大」、香农熵「两种等概率=1 bit / 四种=2 bit / 确定事件=0」、
  HHI「四家均分=0.25 / 完全垄断=1」；另测空数组与非数组明确报错；
- 三套旧测试按新事实改写（**改测试而非放宽断言**）：
  - `formulas-static`：原断言「4 条展示式被标记」→ 改为「无展示式残留」+ 数组型公式可算；
  - `formulas-solve-graph`：原断言「展示式不能反解」→ 改为「数组型公式反解不瞎编」（明确报错或明说无解）；
  - `feedback-defects`：原断言「gini 报展示式」→ 改为「所有公式都可执行」的正向守护。

### 顺带确认

数组型公式反解时**不返回「看起来像答案」的数**——实测给出「没有找到实数解」，符合项目原则。

### 修复：多状态 ODE 实际不可用（2026-11-27 补充）

**缺陷**：`help` 的 ode 条目承诺「一阶方程组（SIR / 捕食模型）与二阶方程都能解」、
`at` 精确取点、返回极值——实际**多状态必发散**，`at` 与极值在代码里**零处实现**。
2026-11-13 把 RK4 主循环换成 `ode-rk4` 时，`parseOde` 的正则退化成只认第一条方程，
右端把后续方程一起吃掉；而全部 ode 测试只覆盖单状态，所以一直是绿的。

| 项 | 修复前 | 修复后 |
|---|---|---|
| SIR 三状态 | 「积分发散」 | 峰值 30.1% @ t=38.4、最终感染 94%（与 2026-11-13 前的数字一致） |
| 简谐 / 二阶降阶 | 「积分发散」 | x(2π)=1、能量守恒 |
| `at` 精确取点 | 未实现 | 线性插值到请求时点 |
| 极值 | 未实现 | `value.extrema` 给 max / min 与时刻 |
| 2000 步 SIR 耗时 | 29.3 秒 | 155 毫秒（浮点实例 + 预编译；BigNumber 在积分路径上没有收益） |

**测试**：新增 `r102-ode-multistate` **26 项**，用守恒/单调/周期等定义性质断言，
并把 help 里的每个示例（SIR、分号/逗号、`dy/dx`、简谐、二阶降阶、缺初值）都变成守护项。

### 新增：过程层最小可用集（2026-11-27）

按《完整世界观缺口分析》第一节补「时间维度」的两块空白，**只补有闭式解的部分**：

| 公式 | 表达式 | 回答什么 |
|---|---|---|
| `epidemic_peak_fraction` | `max(0, 1-(1+ln max(R0,1))/max(R0,1))` | 最严重那周多少人同时病着（R0=3 → 30%） |
| `spread_wave_speed` | `2·sqrt(D·r)` | 疫情/火势/谣言每天推进多远（Fisher–KPP 行波速度） |

- **峰值时刻不造闭式**：没有可靠解析式，改由 `ode` 的 `value.extrema.I.maxT` 给（本轮已修好多状态 ODE）；
- 两条都用**数值解交叉验证**（`r103` 9 项）：峰值比例 vs SIR 轨迹极值（R0=2/3/4 相对差 <3%）、
  波速 vs 一维 Fisher–KPP 显式差分解（相对差 <10%）；
- 边界实测：R0 ≤ 1 时峰值给 0（初版写法在 R0=0.5 时错给 0.386，已用 `max(R0,1)` 夹住定义域）；
- 配方（SIR / SEIR 参数模板）写进 [过程层选型与设计](docs/过程层选型与设计.md)，不新增 operation。

公式库 859 → **861**。

### 新增：战伤结算 + 三份配方（2026-11-27）

**战伤**（此前完全空白：库里有兰彻斯特交战损耗，但没有「倒下的人里多少死」）：

| 公式 | 表达式 | 回答什么 |
|---|---|---|
| `hemorrhage_survival_time` | `体重 × 70 × 0.5 / 失血速率` | 这个伤兵还能撑多久（纯生理学，不依赖历史统计） |
| `casualty_breakdown` | `伤亡总数 × 阵亡占比` | 1000 个倒下的人里多少是死的 |
| `deaths_with_dow` | `KIA + WIA × DOW 率` | 含伤后死亡的总死亡（战地医院的名单） |

时代相关的比例（阵亡占比、DOW 率）**一律作为参数交给调用方**，不预设「通用值」——
PMC 检索拿不到可信的历史区间，按项目原则不编造。

**顺带修一个真缺陷**：`recurrence` 与 ODE 同因——`Engine` 走 BigNumber，
浮点递推的中间结果超过 15 位就抛
「Cannot implicitly convert a number with >15 significant digits」，
`D*(1+0.02)-5` 跑到第 30 期直接崩。已改用浮点实例 + 预编译。

**三份一直没人写的配方**（旧分析列为「成本最低、收益最大」，至今 0 份）：
人口年表（`recurrence`）、资源枯竭（`simulate`）、债务螺旋（`recurrence`），
全部实测可跑并写入 `r105-recipes`（9 项）。

公式库 861 → **864**。

### 新增：家庭结构三条（2026-11-27）

此前「户规模 / 生育间隔 / 世代长度」是 0 条，只有更替生育率。补三条机制式：

| 公式 | 表达式 | 回答什么 |
|---|---|---|
| `birth_interval` | `妊娠 + 产后闭经 + 1/受孕概率` | 多久生一个（Bongaarts 分解；默认 26 月 ≈ 2.2 年） |
| `generation_length` | `初婚 + (间隔/12)×(子女−1)/2` | 两代差多少岁（传统社会约 27.6 岁） |
| `household_size` | `成人 + 存活子女 + 老人` | 一户几口人吃饭（前工业 5~8 人） |

- 「生 6 个 ≠ 养大 6 个」：存活子女数先用 `survival_to_age` 算；
- 边界：`fecundability=0` 不会静默返回 Infinity；
- `r106-household` 12 项（机制方向 + 量级锚点 + 算术自洽）。

公式库 864 → **867**。

### 新增：疾病病程三条（2026-11-27）

传染动力学已有（R0/倍增/峰值/最终规模/隔离/群体免疫）；补个体时间轴与死亡换算：

| 公式 | 表达式 | 回答什么 |
|---|---|---|
| `infection_to_outcome` | `潜伏期 + 病程` | 感染后第几天见分晓（天花 30 天、流感 9 天） |
| `deaths_from_cases` | `病例 × 病死率` | 这些病人里死多少 |
| `cases_from_deaths` | `死亡 / 病死率` | 死一个，实际感染多少（冰山） |

- 潜伏期 / 病程 / CFR **按病种查表**，不内置单一值（流感与肺鼠疫差两个数量级）；
- 特别提醒：**CFR 是「病死率」不是「死亡率」**，分母是病例不是总人口；
- `r107-disease-course` 9 项（正反可逆 + 边界 + 与 SIR 串联）。

公式库 867 → **870**。

### 新增：多纪年换算两条（2026-11-27）

`timeline_check` 只查事件跨度、`calendar-convert` 只做单历法内部；跨历法与年号此前是 0 条：

| 公式 | 表达式 | 回答什么 |
|---|---|---|
| `era_year_convert` | `(源年−源纪元)×(目标年长/源年长)+目标纪元` | A 历法某年 = B 历法哪年（线性历法间仿射换算） |
| `regnal_year_to_absolute` | `年号起始年 + 第几年 − 1` | 某年号第 3 年是哪一年（那个 −1 最常错） |

**只做线性历法**；带闰年的不规则历法不做（需规则表，硬做会算错）。
`r108-era-convert` 6 项（平移/比例/往返/边界/差一）。

公式库 870 → **872**。

### 修复：基础计算审计发现的两个真缺陷（2026-11-27）

按「基础算术 → 单位 → 公式 → 多步 → 跨模块」分层审计（158 条可零参公式冒烟、单位往返、
温度偏移、中文传统单位、极端量级、精度档、链传导），**基础算术与公式层无缺陷**，
但单位显示层发现两处：

| 缺陷 | 现象 | 根因 |
|---|---|---|
| 复合单位显示成冷门单位（第三次复发） | `1 kg*m/s^2` → `tonf`、`1 J/s` → `erg_per_s`、`1 N/m^2` → `Ba`、`1 m^3/s` → `cfm` | result 与 value 是**两条独立格式化路径**，各维护一套白名单，修一条另一条不动 |
| 带单位除零未拦 | `1 m / 0 s` → `Infinity 日行里快` | 非有限检查漏了 Unit 分支（裸数字/字符串/BigNumber/复数都查了） |

修法：
- 两条路径**共用** `normalizeDisplayedUnit`（对准 `STANDARD_DIMENSION_UNITS` 判标准写法），
  冷门名单只维护一处；顺带删掉 3 个死常量与 2 个只定义未调用的函数；
- `evaluate` 补 Unit 的 `magnitude` 非有限检查；
- 用户显式写的单位（`担`、`degC`、`kW`、`km/h`）一律保留，未误伤。

验证：`r109-composite-units` **23 项**；单位相关回归 20 套全绿。

### 新增：本地内核（双体架构 M1，2026-11-29）

**背景**：56 领域评估发现 28 项卡在 TS 生态断层（sympy/scipy/statsmodels/z3 无 JS 等价物）。
按作者提议改为「插件一分为二」：插件保留为转接口，重型计算交给本地 Python 内核。

**探针实测**（本机）：spawn ✅、回环端口 ✅、Python 3.12.10 ✅、sympy 1.14 / scipy 1.17 已装、
`∫₀¹ sin x dx → 1-cos(1)` 端到端 1367 ms；冷启动 import 约 2.4 s。

**M1 交付**：
- `kernel/localmath_kernel.py`：JSON-RPC over stdio（NDJSON），能力 `integrate/differentiate/simplify/solve`；
  表达式过 **AST 白名单**（不用裸 sympify），`__import__`/属性访问被拒；
- `src/features/kernel/client.ts`：常驻子进程、请求 id、超时、错误码映射；
  **常驻后单次调用 4~7 ms**（首次 931 ms）；
- 新 operation `kernel`：`{operation:"kernel", capability:"integrate", expression:"sin(x)", variable:"x", from:0, to:1}`；
- 新错误类型 `timeout` / `unavailable`（只增不改）；
- `r110-kernel` 13 项（握手/符号计算/安全闸/错误映射），无 Python 环境自动跳过。

**底线**：不装内核也能用——内置 872 条公式照常工作，内核不可用返回 `unavailable`。

设计见 [双体架构设计](docs/双体架构设计.md)。

### 新增：本地内核 M2——能力 4 → 14（2026-11-29）

M1 只接了 4 个符号能力；M2 把 scipy/numpy 侧也接进来：

| 类别 | 能力 |
|---|---|
| 符号（sympy） | `integrate` `differentiate` `simplify` `solve` `dsolve`（ODE 解析解）`series`（级数）`limit` `number_theory` |
| 数值（numpy/scipy） | `linalg`（inv/det/eig/svd/norm/rank）`stats`（describe/t 检验/相关/norm_cdf/norm_ppf）`optimize` `root_find` `fft` `ode_num`（RK45） |

**关键修正**：
- `dsolve` 的 `y'` 不是合法 Python 表达式 → 归一成 `Derivative(y, x)`；
- 等号切分后 `" 0"` 的前导空格让 `ast.parse` 报 IndentationError → `symbolize` 统一 strip；
- `ode_num` 的方程参数从 `equations` 改名 `system`（`equations` 已被 solve 的数组别名占用）；
- dispatch 改为**白名单透传**参数（原来只挑 6 个），并补 `ARITY_MISMATCH→missing_params` 等错误码映射。

**验证**：`r111-kernel-m2` 31 项（能力表/符号/数值/数论/错误映射）；`dsolve` 出 `Eq(y(x), C1*exp(-x))`、
`root_find` 出 `1.4142135623731364`、`ode_num` 末端 `0.36809`（≈ e⁻¹）。

### 新增：本地内核 M4——降级与健壮性（2026-11-29）

内核是可选增强，不能让它挂了把整个工具拖死，也不能在能力缺失时硬给一个「看起来对」的结果。

**降级**：内核不可用时自动回退内置能力，并在 `notice` 说明：

| 内核能力 | 回退到 |
|---|---|
| `integrate` | `integral` |
| `differentiate` | `derivative` |
| `simplify` | `simplify` |
| `solve` | `solve`（自动补 `=0`，内置要求等号） |

`dsolve`/`series`/`limit`/`linalg`/`stats`/`optimize`/`fft`/`ode_num` **不回退**——内置没有等价物，
硬回退会让调用方拿到错结果，所以直接报 `unavailable` 并提示装 Python + sympy。

**健壮性**：
- 崩溃重启一次：瞬时故障（宿主杀进程）后下次调用重新拉起；连续两次才判定不可用；
- 能力名先校验再问内核：内核挂了也能区分「能力名拼错」（`unknown_subcommand`）与「环境没装」（`unavailable`）；
- 内核参数（capability/vars/bounds/bracket/system/t0/t1…）登记进 `PARAMETER_SPEC`，消除误报「认不出来的参数」。

**验证**：`r112-kernel-fallback` 11 项——用不存在的可执行文件模拟内核不可用，
验证回退成功、无等价物不硬猜、内置能力不受影响。

### 修复：非整数 Gamma/阶乘直接报内部错误（2026-11-29）

能力盘点时实测发现：`gamma(0.5)` 报 `Integer BigNumber expected`，但 `gamma(5)` 正常。
根因是引擎固定 BigNumber 64 位，而 mathjs 的 `gamma`/`factorial` 在 BigNumber 下只接受整数。

**修法**：捕获这条错误 → 用浮点实例重算一次 → `notice` 如实标注「双精度，约 15 位，末位可能不可信」。
不是静默降级：整数路径仍走 BigNumber 精确算，只有非整数才回退。

| 输入 | 修前 | 修后 |
|---|---|---|
| `gamma(0.5)` | ✗ 内部错误 | √π = 1.77245385（带精度提示） |
| `gamma(1.5)` | ✗ | √π/2 = 0.88622693 |
| `gamma(-0.5)` | ✗ | -2√π = -3.5449077 |
| `gamma(5)` | 24 | 24（不变，仍精确） |

`r113-special-functions` 9 项守护，同时验证 `10^20+5` 精度与 `1/0` 错误语义没有退化。

### 新增：内核 M5——六个零新依赖扩展能力（2026-11-29）

按「先实现再说」的原则，把此前判为「缺」的领域用**已装的 sympy/scipy/numpy** 补上，不引入任何新依赖：

| 能力 | 补的领域 | 实测 |
|---|---|---|
| `special` | 2 特殊函数 | erf(1)=0.842701、B(2,3)=1/12、J₀(2.5)=-0.048384 |
| `combinatorics` | 9 离散数学 | C(10,3)=120、P(5,2)=20、Catalan(5)=42、p(10)=42、S(5,2)=15 |
| `markov` | 25 随机过程 | 两状态稳态 π=[5/6, 1/6]（手算锚点） |
| `fractal` | 56 分形几何 | 直线→1.00、32×32 网格→2.00 |
| `nonparam` | 52 非参数统计 | KDE/Mann-Whitney/Wilcoxon/K-S |
| `sysid` | 53 系统辨识 | AR(1) 还原 a=0.8、R²=1 |

**踩到的坑（都在测试里抓到）**：
- `besselj` 返回未求值的 sympy 符号对象 → 必须显式 `sp.N()`；
- `npartitions` 在 sympy 1.13 起弃用 → 自研 DP 算整数分拆；
- `gaussian_kde` 对单点返回 shape (1,) 数组 → `float()` 报「0-dimensional」；
- 新参数（k/y/transition/points/sizes/output/input）没进 dispatch 白名单 → 内核收不到；
  漏登记 PARAMETER_SPEC 还会让每次调用都弹「认不出来的参数」。

`r114-kernel-m5` 19 项守护，断言全部用独立锚点（解析值/手算），不拿另一个引擎的结果当标准答案。

### 新增：内核 M6——第二批零新依赖能力（2026-11-29）

延续「先实现再说」，继续用已装的 sympy/scipy/numpy 补齐，仍不引入新依赖：

| 能力 | 补的领域 | 实测锚点 |
|---|---|---|
| `tensor` | 46 张量分解 | CP 分解（交替幂迭代），纯 rank-1 张量相对残差 2.2e-16，λ=√125 |
| `omp` | 47 压缩感知 | 正交匹配追踪，从 4 维观测恢复稀疏支撑 {0,1}、系数 [1,2] |
| `integral_eq` | 39 积分方程 | 第二类 Fredholm（Nyström + 中点求积），x=1+½∫x → x≡2 |
| `fuzzy` | 27 模糊数学 | 并/交/补/α截集/模糊基数 |
| `control` | 16 信号与控制 | 极点/稳定性/可控性/可观性（A=[[0,1],[-2,-3]] → 极点 -1,-2） |
| `order` | 45 序理论 | 自反+传递闭包检查，全序/偏序/离散序判定，极小元与极大元 |

**两处实现细节**：
- 复极点不能直接进 JSON → `poles` 实部给 float、复极点给 `[re, im]`；
- 张量分解用交替幂迭代逐分量贪心（确定性，seed 无关），而非初始化随机的 ALS。

`r115-kernel-m6` 19 项守护（含「不可控系统必须判不可控」「隶属度越界必须报错」这类负向断言）。

### 新增：内核 M7–M10——23 个模块一次补齐（2026-11-29）

按「先做模块，再一次性测」的流程，把剩余可自研领域全部实现，内核能力从 14 → **49 个**：

| 批次 | 能力 | 补的领域 |
|---|---|---|
| M7 | `survival`（KM/Weibull/log-rank）`kriging` `kalman` `sensitivity` `doe` `mcmc` | 33 生存、48 空间统计、50 卡尔曼、36 敏感性、37 实验设计、51 MCMC |
| M8 | `logic`（DPLL）`lqr` `causal`（DID/IV）`ml`（linreg/logreg/kmeans）`fem`（1D 泊松）`actuarial` | 12/28 逻辑、24 最优控制、35 因果、18 ML、32 有限元、34 精算 |
| M9 | `crypto`（RSA/ECC）`finance`（Black-Scholes）`game`（纳什）`dynamics`（Lyapunov/分岔）`info` `signalproc` | 26 密码学、22 金融、21 博弈、20 动力系统、17 信息论、16 信号 |
| M10 | `lie` `diffgeom` `complex`（留数）`econometrics`（固定效应）`proof`（等价性） | 43 李代数、23 微分几何、40 复分析、49 计量、28 定理证明 |

**独立锚点验证**（全部与解析/手算一致）：KM S(1)=0.75、log-rank p=0.0018、Black-Scholes 10.4506、
RSA n=3233/d=2753、ECC 2P=(6,3)、单位球面 R=2、FEM u(0.5)=0.125、生命表 e0=2.12、
DID 效应 3、LQR 增益 [0.917, 1.682]、MCMC 均值 0/σ=1.02、BSC 容量 0.531。

**踩到的坑（全部是参数名撞类型）**：`x`（number）→ `design`、`y`（number）→ `labels`、
`samples`（integer）→ `samplePoints`、`q`/`r`（number）→ `qMatrix`/`rMatrix`、
`p`（integer）→ `probabilities`、`at`（array）→ `atPoint`、`query`（string）→ `queryPoint`、
`variables`（object）→ `varCount`、`levels`（integer）→ `doeLevels`。
（`doeLevels` 后来又回退为 `levels`——实现与 PARAMETER_SPEC 一直用的都是 `levels`，见本文件最上面的契约一致性一节。）
**教训**：给内核加能力前先查 PARAMETER_SPEC 里这个键的既有类型，否则运行期才炸。

`r116-kernel-m7plus` 37 项守护（全部走 tool.execute，验证接线与参数名）。

### 新增：内核 M11——最后 6 个「轻量可实现」的代数方向（2026-11-29）

把原本判为「需要 Macaulay2/Lean/GAP」的领域里**能自研的那部分**做掉，内核 49 → **55 个能力**：

| 能力 | 补的领域 | 实测 |
|---|---|---|
| `groebner` | 30 交换代数 | lex 序 Gröbner 基；理想成员判定（x³−1 ∈ ⟨x²−y, xy−1⟩） |
| `category` | 31 范畴论 | 有限范畴：复合封闭、单位元、结合律检查 |
| `homology` | 38 代数拓扑 / 54 同调代数 | 单纯复形 Betti 数：S¹ → β₀=1,β₁=1,χ=0 |
| `operator` | 41 泛函分析 | 谱半径/算子范数/条件数/有界性 |
| `proofcheck` | 42 形式化证明（轻量） | 命题逻辑证明步骤校验（每步由前件推出） |
| `grouprep` | 44 表示论（轻量） | 置换群的阶/轨道/可迁性 |

**两个坑**：
- `sp.reduced()` 返回 **Poly**，直接与 0 比较恒为 False → 必须 `as_expr()` 再判；
- `target` 不在 dispatch 的参数白名单里，被静默丢弃 → 内核收不到目标多项式，`inIdeal` 永远缺。

至此 56 领域里**剩余 6 个**确实需要专用系统（Macaulay2 的交换代数深层、Catlab 的范畴论、gudhi 的持续同调、
Lean/Coq 的形式化证明、GAP 的表示论、SageMath 的代数数论），与本插件「零外部依赖」的边界冲突，明确不做。

`r117-kernel-m11` 15 项守护。

### 修复：内核能力清单的单一事实源（2026-11-29）

**真实集成测试暴露的缺陷**：DSH 重启前宿主加载的是旧插件（白名单 20 个能力），
而磁盘上的内核脚本已是新版（55 个能力）→ 调 `survival`/`homology` 全部报
「未知内核能力」，但 `capabilities` 又列出 55 个。**同一件事有两个事实源**。

改法（方案 §7.3 单一事实源）：
- `assertKernelCapability` 首次调用向内核要 `capabilities` 并缓存（~5 ms），此后以内核为准；
- 内核不可用时退回 `FALLBACK_CAPABILITIES` 静态集合——**只用于区分「名字拼错」与「环境没装」**，
  保证 r112 那条语义不退化（没装 Python 时传错名字仍报 `unknown_subcommand`，不会一律 `unavailable`）。

验证：正常能力、未知能力、空能力、内核不可用回退内置、内核不可用无等价能力，五条路径全通；
r110–r117 + skill-sync 共 9 套 193 项全绿。

## [3.2.1] — 2026-11-26

**修复发布后验证发现的缺陷：`5 m/s` 在工具输出里仍显示成 `288.018 日行里快`。**

### 问题

3.2.0 发布后按规矩装到临时目录实测，发现：

| 输入 | `result`（给读者看的） | `value`（辅助字段） |
|---|---|---|
| `5 m/s` | `288.018 日行里快` ❌ | `5 m/s` ✅ |

上一条（3.54.0）只修了 `value` 路径，**`result` 从未修好**——之前测试只看 `value`，所以误判为已修复。

**根因**：判据顺序错了。mathjs 把 `5 m/s` 的单位换成内部代号 `czxxl` 后，
代码先执行 `restoreCjkUnitNames` 把它还原成中文名「日行里快」，
此时判据（只认 `cz` 形态）已经认不出，于是原样输出。

### 修复

- 判据补上「被代换的具名中文单位」（日行里快 / 驿马日行 / 日行里 / 一天走里）；
- `result` 与 `value` 两条路径统一判据；
- 用户自己写的中文单位（`担`、`里`、`时辰`）仍然原样保留——那是他明确要的，不能动。

### 验证

- 发布后安装实测：`5 m/s` → `5 m/s`、`1 kg to 担` → `0.02 担`、`1 m/s to 里/时辰` → `14.4 里/时辰`；
- 全量 **159 套 / 3,550 项全绿**。

## [3.2.0] — 2026-11-26

**3.1.0 之后的全部改动归并为此版**（原作者要求：版本号虚高，多为小修补）。

> 完整逐版明细见 [docs/CHANGELOG-历史明细-3.x.md](docs/CHANGELOG-历史明细-3.x.md)。
> 原编号 3.2.0 ~ 3.56.0 共 70 条，均未在 npm 发布过。

### 地图体系（本版最大一块）

- **文本地图**：`world-map` 按真实国界光栅化，支持 ASCII 多尺度、格子粗细自主编辑；
- **多层分层**：政权 / 水系 / 地形 / 海拔各自成层（一张图面积有限，分层才放得下细节）；
- **真实地球历史节点**：`earthNode` 取中世纪 / 一战前 / 二战前 / 冷战等时点的真实格局；
- **SVG 矢量**：精细、可缩放、可编辑，仅在需要精细呈现时用；
- **拓扑模型**：地图可存成模型，支持 save / load / list / export；
- **预存模板**：镇内路网 / 都城防御 / 矿区运输链 / 边境哨所，免手写节点即可算最短路与割点；
- **1914 欧洲精修**：按作者提供的历史地图核对，22 个政权、167 国各归其一。

### 对外服务化

- `mathEngine` cordis 服务：给其他插件用的结构化门面（与工具共享同一引擎）；
- 自定义单位**命名空间**：每个世界一套独立引擎，互不污染；
- 公式代入 / 区间估算 / 自创常量；
- **货币符号库**：现代 / 古代 / 架空货币的中文名、国际符号与缩写；
- 自定义公式链（服务化最后一块）。

### 单位体系

- 复合单位不再显示成冷门内部代号（`1 J/g` 曾是 `1e+5 raddose`、`1 N*m` 曾是 `1e-44 foe`）；
- 修复裸写 `m/s` 被内部合成名劫持（`5 m/s` 曾算成 `288`）；
- 除法链缺括号时给出可执行提示（不改语义——`6/2/3=1` 是数学约定）。

### 路由与架构

- **意图路由**：用错入口时给可执行建议，12 类识别，决策树式（先排除再定位）；
- **任务分诊**：直答 / 对账 / 推演 / 查证四条路，直答跳过全部 11 步推演；
- **参数读取模块**：`num`/`str`/`bool`/`rec`/`strList` 五个函数收编 151 处重复取值；
- **提交前守卫**：pre-commit 跑 typecheck / doccheck / preflight，`doccheck` 新增块注释提前闭合检测。

### 天文与工具

- `astro rise-set` 改按**当地日切窗口**（原按 UTC 日切，跨时区会取到次日日出）；
- 压力测试多轮修复（`label` 字符清洗、`calls` 批量标签、符号查询短路、写入性能）。

### 质量

- 全量 **159 套 / 3,550 项全绿**；
- 新增回归套件：`r88`~`r100`（声明对齐、地图、拓扑模板、意图路由、任务分诊、参数模块、真实材料 fixture）。


## [3.1.0] — 2026-11-16

**「硬核推演」批次**：把天文、封闭系统、历史推演、工程校核、优化、系统动力学
全部接成一条链，并把分散的数据存储收敛为统一数据层。operation 从 45 增到 61。

### 新增

- **天文（`astro`）**：真实地球历表（日出日落/太阳高度/月相）、任意天体开普勒轨道、
  双星、行星系统（希尔球/洛希）、引力与相对论（史瓦西/ISCO/时间膨胀/红移）、
  历法推导与换算、观测精度→科技（望远镜/六分仪/航海钟/圭表/历法漂移）。
  依赖 `astronomy-engine`（MIT）。
- **封闭系统**：避难所/生物温室日需求（`enclosure`）、闭环自持上限与故障小时数
  （`closed-loop`）、多舱段连通与泄漏（`compartments`）、千万级舱室网络
  （`megastructure`）、海绵状小空腔（`sponge`）。
- **历史推演**：确定性 PRNG（LCG）、冲突/贡赋（`conflict`，Axelrod 模型）、
  纪元划分与危机（`history`）、分支对照（`diverge`）。三者可一站式串联。
- **工程校核规则表**（`topology` 的 `kind`）：建筑、载具、舰船、太空舰船、太空建筑、
  避难所、温室、闭环、舱室网络、海绵、机械、液压/气动、多级传动、热工、电气、流体。
  规则表在 `src/data/topology-assessments.json`，新增类型只改数据。
- **优化（`optimize`）**：线性/整数规划（`javascript-lp-solver`，Unlicense）。
- **系统动力学（`simulate`）**：存量/流量欧拉演化（人口-资源-捕捞），给时间序列与拐点。
- **目标回溯（`backtrace`）**：先匹配模型链（9 条，world→人口→财政、文明→历史等），
  未命中回落公式链；输出链、缺参、可执行调用序列。
- **完整世界编排**：`world` 的 `profile:"full"`——骨架→可耕土地→承载力→百年人口→
  粮食上限→疆域半径→舱室需求，并给出**瓶颈**。
- **跨模块对账（`crosscheck`）**：5 项同一物理量两份实现比对（逃逸速度/一年天数/
  排水量/耗氧/人口）。
- **统一数据层（`data`）**：记录/版本/查询/全文检索/血缘/统计/导入导出/压缩/迁移；
  任意 operation 可加 `saveAs` 自动入库。
- **三类门面**：`calc`（数值公式）、`derive`（推演对账）、`manage`（帮助工作区）。
- **历法换算**（日期↔年日）与**后勤时延**（疆域半径上限）。
- **公式库 757 → 803**（建筑/舰船 16 条、机械 14 条、封闭系统 14 条、居住密度/生长能量等）。
- **单位**：本地单位全维度注册进 UCUM（820 个）、古代/传统单位穷举 201 条（22 个文明）。

### 变更

- **功能合并**（旧名保留为单向别名）：`quick_feasible`→`feasibility(quick)`、
  `world-build`→`world(profile:"full")`、`formula-table`→`formulas(query:"table")`、
  `world_state`→`data` 的 `kind:"setting"`。
- **数据层统一**：变量/常数/自定义公式/实体类型/设定库/推演归档/拓扑模型五处存储
  收敛到 `<workspace>/.artifacts/datastore/`；旧文件首次读时自动导入。
- **帮助与技能文本精修**：skill 速查表按门面重排（19,958→14,425 字符），
  help 补 6 个章节（astro/history/conflict/diverge/backtrace/facade），49→55 节。

### 修复

- **错误结构化**：语法错从 `internal` 改为 `syntax`；未知 operation 从 THROW 改为
  `invalid_argument`；8 类失败全部带 `{type,message,hint}`。
- **world**：小行星 `planetMass` 下限放到 1e-6；小值重力显示改科学计数（0.00g→2.20e-3g）。
- **balance**：跨量纲改为分项盘点（最短板按覆盖率比）；速率单位归一（吨/年、m^3/年）。
- **公式**：结果单位 UCUM 自检（`unitValid/unitUcum`），描述性单位不误报。
- **数据层**：修正重复 `datastore` 子目录；归档读取按版本升序（原来 compare 取错最新版）；
  设定库列表改从数据层取。
- **对账发现**：ship 排水量 t vs 公式 kg（差 99.9%）、一年天数 秒 vs 天（换算方向反了）——
  两处口径冲突已修正并纳入 `crosscheck` 守护。

### 测试

**97 套 / 2,401 项全绿**；`doccheck` / `preflight` 通过。新增套件：`astro`、`orbit`、`system`、
`gravity`、`calendar`、`astrotech`、`world-calendar`、`enclosure`、`closure`、`megastructure`、
`sponge`、`mechanism`、`hydraulic-train`、`physical-systems`、`optimize`、`system-dynamics`、
`backtrace`、`model-chains`、`history-prng`、`conflict`、`diverge`、`history-sim`、`data-store`、
`data-store-advanced`、`crosscheck`、`world-build`、`dedupe`、`facade`、`error-structure`、
`r44-fixes`、`run-log`、`topology-examples`、`topology-engineering`、`assessment-rules`。
## [3.0.0] — 2026-11-13

**v3 重写（rewrite/v3 分支）**。这一版把实现按「数据 / 功能 / 入口」三层重排，
功能与输出契约保持不变，测试从 14 套扩到 42 套。

### 新增

- **入口分层**：`dispatch.ts`（45 个 operation 路由）+ `tool.ts`（schema/execute/render）；
  `index.ts` 保留老实现作回退，但工具入口已切到新层。
- **新 operation**：`chain`、`threshold`、`scaling`、`anchor`、`quick_feasible`、
  `hierarchy`、`world_state`、`units_audit`、`timeline_check`、`extract_numbers`。
- **实体拓扑**（`features/topology/`）：距离/最短路径/视线/可达预算、建筑与载具容量、
  七条通用规则（闭合/对称/无环/可达/容量/连续/一致）。
- **公式库**（740 条，原 665）：
  - 结构化：65 条补单位、4 条展示式标记（求值时报「展示式」而非语法错）；
  - 静态校验：665→740 条全部过 parse/符号/单位/sources 检查；
  - **反解**（`solveFor`）：符号解 + 数值兜底 + 代回验证，多解/无解明确报告；
  - **公式即函数**：参数契约（必填/默认）、缺参报错、调用结果带相邻公式；
  - **关系图**：按共用物理量（`quantity` 量名，525 个）、共用常数、同标签连边，40,794 条边；
  - **符号量名注释**：同名异义（如 `n`：物质的量 vs 数量）连上但标注。
- **权威信源体系**：`docs/公式信源体系.md`（NIST CODATA/DLMF、OpenStax、MIT OCW 等，
  含实测可达性）；新增 75 条公式带 `sources`（教材章节 + URL + 许可 + 访问日期）。

### 修复

- `noonElevation` 北半球冬至返回夏至值（45°N 68.44° → 21.56°）；
- `feasibility` 字符串单位被静默丢弃、未知 id 假通过；
- `chain` 断点用累计占比（永远判末段）→ 改增量占比；
- `scaling` 强度指数缺省 0；
- `algebrite` 特征值输出带省略号导致 `eig` 假失败；
- 德拜低温热容系数 `9R` → `(12π⁴/5)R ≈ 233.8R`（偏低约 26 倍）；
- `doccheck` / `preflight` 历史遗留（5 个 core 文件缺 `@module`、graph.ts 常量无注释）。

### 测试

42 套 / 1,756 项全绿（含新增 `skills` 同步检查 39 项）。

## [2.3.25] — 2026-11-10

**`derivation` 缺参数提示：从「一句话」改成「照着做」。**

### 问题

6 个子命令在缺参数时只回一句话：

```
backSolve  70 字符「缺参数：anchor（锚点 id）与 anchorValue」
impact     21 字符「需要 traceTarget（要改的量名）」
compare    24 字符「缺 compareFrom（起始版本，如 v1）」
diff       21 字符「需要 diffA 与 diffB 两张表名」
```

用户看完仍不知道该填什么，尤其：

```
① anchor 是驼峰 id（creatureHeight），拼错就找不到
② traceTarget 必须是依赖图里的节点名（76 个里的一个）
③ compare 需要先 archive 一版，而新工作区根本没有版本
④ diffA/diffB 其实是工作区名 —— 原提示写「表名」是错的
```

### 第 ④ 条是实质错误，不只是提示不足

读 `diffTables` 的实现：

```ts
const names = listWorkspaces().map(item => item.name)
if (!names.includes(aName)) return { message: 'A 表不存在' }
```

它比对的是**两个工作区**。用户按「表名」去填七张推演表的名字
（「项目卡」「变更清单」…）**必然失败**。已改为「两个工作区名（不是七张表的名字）」。

### 修法：给真实候选 + 可复制调用 + 前置条件

**① backSolve** —— 直接列出现有锚点：

```
需要两个参数：
  anchor      锚点 id（驼峰，如 creatureHeight）
  anchorValue 你想要的叙事值（正数）

  {"operation":"derivation","derivation":"backSolve","anchor":"creatureHeight","anchorValue":50}

可用的 anchor（共 4 个）：
  creatureHeight · flyingCreatureMass · buildingHeight · mountainHeight
```

**② compare** —— 先查有没有版本，没有就直说该先做什么：

```
这个工作区还没有归档版本，无法对比。
先存一版：{"operation":"derivation","derivation":"archive"}
改点东西后再存一版，然后：{... "compareFrom":"v1"}
```

**③ impact** —— 从依赖图取真实节点清单：

```
需要 traceTarget（要改的量名，须与依赖图里的节点同名）
可查的量（共 76 个，前 12 个）：hbar · h · R · kB · NA · mu0 · epsilon0 · c · …
```

**④ diff** —— 纠正说法并给出工作区情况。

### 关键判据：提示里的每个示例都必须真能跑

否则就是把用户从「不知道填什么」变成「填了报错」—— 比原来更糟。

新增 `test/derivation-hints.mjs`（28 项），核心断言：

```
从提示文本里抽出 JSON 示例 → 直接拿去 runMathTool → 断言 ok
清单里出现的第一个节点名 → 拿去查 → 断言真的存在
```

**实测确认**：`backSolve` 与 `impact` 的示例都真能跑通。

### `graph` 与 `fantasy` 检查后未改

- `graph` 已有真实数据（节点 40 / 连线 62 / 4 层）+ 指向 `value.graph`
- `fantasy` 已有完整字段说明、三种 source、永动机禁令提醒（218 字符）

测试里加了断言防止将来把它们改坏。

### 状态

| 指标 | 之前 | 之后 |
|---|---|---|
| 测试 | 121 套 / 5893 项 | **122 套 / 5921 项** |

---

## [2.3.24] — 2026-11-10

**审视 29 份实践文档，修掉 3 处「半修」缺陷 + 1 处检索误导。**

### 方法：先核对文档，再逐条实测

读了全部 29 份实践文档（11 份已采纳、2 份未采纳、16 份 docs）。重点是两份**未采纳**的：

- `math_execute_问题与建议.md`（8 个问题）
- `工程公式缺口与公式库扩展建议.md`（36 条建议）

**逐条实测后，8 个问题分化了：4 个已修、3 个半修、1 个是设计取舍。**

### 缺陷① `sanity` 越界时 `items[].ok` 仍是 `true`

```
{expr:'999999', sanity:{max:1000}}
→ items[0].ok = true            ← 越界了却说成功
→ magnitudeWarnings: 1          ← 数字在，但说不出「是哪一条」
```

程序化调用方只看 `ok` 会认为这条通过。

**修法：新增 `sanityStatus` 字段**，而不是改 `ok`：

```
ok: true,  sanityStatus: 'violated'   ← 算对了，但越过你给的锚点
ok: false, error: 'non_finite'        ← 根本没算出来
```

理由：`ok` 的语义是「算得出来吗」，锚点越界是「算了但不符合判据」。
混为一谈会让调用方以为公式算错 —— 而本工具最核心的性质就是「不猜判据、只比对」。

没给判据的条目不写该字段（「没检查」≠「检查通过」）。

### 缺陷② 批量失败时顶层拿不到失败原因

顶层 `error` 保持 `undefined` 是**有意的**（避免「某条错」被读成「整批错」）。
但调用方确实拿不到汇总 —— 只能读中文或翻 `items[]`。

**修法：新增 `errorTypes` 汇总**，不动 `error` 语义：

```
errorTypes: { non_finite: 1, unknown_symbol: 1 }
```

### 缺陷③ 提示词让 AI 找不存在的标签

```
world      → 输出 [量级] [精确] [仅方向] ✓
evaluate   → 0 次命中                    ✗
```

提示词原文写「`[精确]/[标度]/[量级]/[仅方向]` 是可信度标签，引用时保留」——
但最常用的 `evaluate` 从不输出这些。

**修法：说清适用范围**（不是给 evaluate 硬加标签，那对纯算术是噪音）：

```
· 可信度标签 [精确]/[标度]/[量级]/[仅方向] 只在推演类（world/derivation）出现；
  evaluate/formula 只给 (~10ⁿ) 量级附注。
```

提示词 897 字符（上限 900）。**压缩时撞破两条原有断言**（「选 operation 段必须最长」），
选择压缩内容而非放宽限制。

### 缺陷④ ★ 检索「假装有结果」

实测发现两个标本：

```
query="作用量"  → 11 条，首条「两平行导线间的作用力」   ← 整串零命中
query="机械"    → 5 条，首条「指数分布的均值」         ← 命中的是 desc 里「机械件的磨损不是」
```

根因是中文滑窗把「作用量」切成「作用」「用量」，各自命中了别的公式描述。

**危害不是「排序不好」，而是「看起来像有」** —— 用户以为库里有这么多相关内容，
逐个点开才发现全不相干，**于是不会去补那条真缺的公式**。
（本项目一贯原则：假关系比没有关系更糟。检索层面同理。）

**修法：区分标注，不假装**：

```
有精确：匹配 "齿轮" 的公式（5 条，前 3 条精确命中）
无精确：⚠ 没有精确匹配 "作用量" 的公式；以下 11 条只是描述里出现了相近的词
```

不直接返回空 —— 子词结果仍有参考价值（用户可能记错词），但必须**显式降级**。

### 顺带确认一个真缺口

`作用量 S = W×T`（实践文档 M1，称「02 卷全书的决策框架」）**库里确实没有**。
之前被模糊检索掩盖了 —— 现在检索诚实了，缺口才看得见。测试里留了一条断言让这个缺口保持可见。

### 已被修复的（对照文档）

| 文档问题 | 现状 |
|---|---|
| 2.1 label 里的「万」触发警告 | ✅ 已修（实测 0 误报） |
| 2.3 precision 调低静默算错 | ✅ 已修（有 notice 明确警告） |
| 2.7 workspace 变量累积无提示 | ✅ 已修（列出变量名） |
| 2.8 world 缺分级标注 | ✅ 已修（【推导链】+【模型可信度】） |
| 2.2 evaluate 不做量纲检查 | ⚠️ **设计取舍**：裸数字无法判断量纲，工具不该猜 |

### 状态

| 指标 | 之前 | 之后 |
|---|---|---|
| 测试 | 119 套 / 5851 项 | **121 套 / 5893 项** |
| 提示词 | 897 字符 | 897 字符（内容换了，长度守住） |

---

## [2.3.23] — 2026-11-10

**重构：消除 34 处跨文件重复，修掉 4 个静默覆盖的公式 id。**

按用户要求「检查插件代码，参考成熟开源方案重构」。先做诊断再动手。

### 诊断结果

```
117 个 .ts 文件 / 54341 行
最大文件 src/index.ts 5305 行（但无重复代码，是 50 个函数的平铺集合）
跨文件重复片段：34 组
```

### ① 数字格式化：7 个文件各写一份

这是最大的重复。各文件阈值与位数都不同：

```
anchor-solve / summary   fmt    ≥1e6 或 <1e-2 → exp(2)，否则 prec(3)
pipeline                 fmtNum ≥1e5 或 <1e-2 → exp(2)，否则 prec(4)
custom-op / derivation   sci    ≥1e5 或 <1e-3 → exp(3)，否则 prec(5)
units-op / units         show   ≥1e15 或 <1e-4 → exp(4)，否则 prec(6)
param-units              fmt    ≥1e6 或 <1e-3 → exp(3)，否则 prec(4)
```

**为什么不用 d3-format**（周下载 1 亿、0 依赖的成熟库）：

```
① 本项目非有限值显示 —，d3 显示 NaN
② 指数阈值是硬阈值，d3 的 ~g 是「有效位数」语义，行为不同
③ 51 处测试锁定这些输出，换库会连锁破坏行为契约
```

所以**学它的接口设计（单一职责、可参数化），不学它的实现**：
新增 `fmtNumber(value, opt)` + 三个语义化包装（`fmtShort`/`fmtSci`/`fmtShow`），
7 处变体全部改为调用。行为逐位不变（118 套测试验证）。

### ② planck：两处硬编码物理常数

`sky.ts` 与 `stellar.ts` 各有一份**完全相同**的 `planck`，且都在函数里写死
`h = 6.62607015e-34`、`c`、`k` —— 而 `CONSTANTS` 里都有。

若哪天改 α 联动常数，这三处会**静默不同步**。已收进 `core-physics.planckRadiance`。

### ③ 量纲顺序清单：抄了一份 30 项数组

`ops/units-op.ts` 复制了 `units-data.ts` 的完整 `DIMENSION_ORDER`。
后果：新增量纲时若只改 `units-data`，**单位清单里看不到它**，且不报错。

### ④ world 顶层参数：两处抄同一份

`derivation-op` 与 `feasibility-op` 各自写了一遍
`['planetRadius', 'planetMass', 'rotationHours', 'obliquityDeg']`。
加一个新便捷参数时只改一处，两个操作就会对同一份输入给出不同结论。

已抽成 `shared.WORLD_TOP_LEVEL_KEYS` + `mergeWorldArgs`。

### ⑤ ★ 4 个公式 id 被静默覆盖（最严重）

```
spring_energy        formula-library.ts  ← 被覆盖，永不加载
                     formula-library-basic.ts  ← 实际生效
lc_resonance         同上
thermal_stress       formula-library.ts  ← 被 formula-library-story.ts 覆盖
city_wall_perimeter  perception.ts       ← 被 story2.ts 覆盖
```

`FORMULA_INDEX.set` 是「后者覆盖前者」，**没有任何报错**。
症状：按名字查「弹簧势能」查不到，`FORMULAS.length` 比预期少 4 —— 但少 4 没人会注意。

已删除 4 条重复副本（保留原版，内容完全相同），公式数 669 → **665**。
新增 `test/formula-integrity.mjs`（9 项）守：id 唯一、INDEX 与数组一致、字段完整。

### ⑥ 分隔符解析：两个版本行为不一致

`ode.splitOdeEquations` 认 `{}`，`systems.splitEquations` 不认。
同一份输入（含 `{}`）在两条路径上拆出不同结果。已统一由 `systems` 承载。

### 结果

| 指标 | 之前 | 之后 |
|---|---|---|
| 跨文件重复片段 | 34 | **3**（剩余均为 import 语句等合理重复） |
| 重复公式 id | 4 | **0** |
| 公式库 | 669 | **665**（删 4 条重复副本） |
| 测试 | 118 套 / 5842 项 | **119 套 / 5851 项** |

改动：23 文件，+278 / −209 行。

### 一条自我提醒

补 `doccheck` 时连续被挤掉 7 处导出注释（我插入代码时覆盖了相邻的 JSDoc）。
这是本项目第二次犯同类错误（历史记录里也有）。
教训：**改完 src/ 立刻跑 doccheck**，它会逐一点名，比事后用正则修补可靠。

---

## [2.3.22] — 2026-11-10

**多步推演：把规则写进提示词，让 AI 按工具的真实接口串调用。**

用户要的是「每个值在运算中变成不同物理量，带标记进入下一个算式，直到跑完」。

### 我先试了做成自动执行器，实测失败

我写了 `src/chain-runner.ts`（约 400 行），尝试让工具内部自动跑完一条链。结果：

```
22 条链 / 259 步，只有 9 步声明了依赖（3.5%）

sys-energy  19 步  0 条依赖
sys-travel  15 步  0 条依赖
sys-military 8 步  0 条依赖
```

打开能源链看：窑炉热平衡、锅炉煤耗、卡诺效率、制冷 COP、储热、导热、泵功率、
扩散、蒸汽、辐射、RC 滤波、风功率、水轮机 —— **这些是并列主题，不是依赖链**。

**「链」目前是主题分组。** 让一条并列清单顺序执行，只会得到一堆相互无关的数。
执行器已删除（不留死代码）。

### 改用：规则进提示词

「先算什么、把哪个输出喂给哪个参数」这个判断**工具做不了，必须 AI 做**。
所以把规则写进系统提示注入（`brief` 与 `full` 两档都写）：

```
**多步推演：把上一步的输出喂给下一步**
· 拿输出：value.answer 是全精度裸数，value.unit 是单位（如 m/s^2）
· 下一步的 overrides 直接写这个数；带单位的字符串也行：{g:"9.82 m/s^2"}
· 换单位不必手算：{g:"9.82 m/s^2"} 喂给要 N/kg 的公式，工具自动换算
· 先查链条：formulas query="sys:sys-energy" 看这一步该接谁
· ⚠ 链条是主题分组，不是严格依赖 —— 顺序要你自己判断，别机械照抄
```

最后一条尤其重要：**不说清楚，AI 会机械顺序执行 19 步并列主题。**

### 提示词承诺的每件事都必须实测可用

新增 `test/multistep-prompt.mjs`（23 项）。最有价值的是这一节：

```
提示词说「带单位的字符串也行」→ 实测 {g:"9.82 m/s^2"} 可作输入 ✓
提示词说「换单位不必手算」    → 实测 N/kg 与 m/s^2 得到同一结果 ✓
提示词说「value.answer 是裸数」→ 实测 Number() 可解析，且 unit 单独给出 ✓
```

**若提示词写了一个不支持的接口，AI 会照写然后失败 —— 那比不写更糟。**

测试里还有一个真实的三步串联范例（M/R → 重力 → 山高 → 直减率），
验证「输出 → 下一步参数」这条链真的能跑。

### 顺手修正：量纲判断改用 mathjs

之前我手写了 400 行 `composeDimension` + 一张 KNOWN 表（用户提醒「先去 GIT 查现成的」）。

**mathjs 本来就提供 `dimensions` 向量，项目早已依赖它**：

```
'm/s^2' → [0,1,-2,...]
'N/kg'  → [0,1,-2,...]   ← 自动认出是同一个量纲
```

我手写那张表**根本认不出 `N/kg` 与 `m/s^2` 等价**。已改为 mathjs 实现，代码 400 行 → 90 行。

复合单位识别能力（实测）：

```
m/s^2 ✓  N/kg ✓  kg/m^3 ✓  W/m^2 ✓  mol/L ✓  Pa*s ✓  J/K ✓  N*m ✓
```

### 一处诚实交代

搜过 npm（`js-quantities`、`dimensional`、`convert-units`）与 GitHub，没有能直接替换的 ——
它们解决「解析单位字符串」，而我卡的是「从中文描述里把单位抠出来」（NLP）。
部分确实要自己写，但只需 20 行归一化，不是 400 行。

### 状态

| 指标 | 之前 | 之后 |
|---|---|---|
| 测试 | 117 套 / 5819 项 | **118 套 / 5842 项** |
| 提示词 | 691 字符 | **963 字符** |
| 删除 | — | `chain-runner.ts`（未接入且实测无效） |

---

## [2.3.21] — 2026-11-10

**把公式库与世界观推导耦合起来。** 这是用户最初的诉求（「自动通过公式推导出整个世界」），
也是本项目一直存在的结构性缺口。

### 问题：两边各算一套，数字碰巧一致

实测确认：

```
grep -c "formula" src/world.ts  →  1（那唯一一处是 import CONSTANTS 常量表）
```

**`world.ts` 完全不引用公式库。** 它自己算 surfaceGravity / escapeVelocity /
maxMountainHeight…，而公式库里也有同一批公式。

当前数字一致（实测对账 4 项全对），但那是**因为当初抄对了，不是结构保证一致**。
本项目已经吃过一次同类的亏（README 写 404 条而代码 442 条）。

### 为什么不能直接让 world import 公式库

两个原因，实测都踩过：

```
① 重量：formulas.ts 会拉进 631 条公式与 mathjs 全依赖，而 world 只需 4 个算式
② 口径：building_height_limit 的 strength，world 用 1.3e8（由 α 推出），
        公式库默认 2e8 —— 算出的山高差 54%（4.9 km vs 7.54 km）
```

若直接让 world 调公式库，就得把「α → 材料强度」那条链也搬进去，
而它依赖 `provenance.ts` 与 `constants-graph.ts` —— **会形成双向依赖**。

### 做法：抽一层零依赖的纯函数（单一数据源）

新增 `src/core-physics.ts`：11 个纯函数，**零依赖**。

```
core-physics.ts（本文件，纯函数）
     ↑                    ↑
world.ts            formula-library.ts
（推演用）           （对外暴露成公式）
```

依赖单向：两边都指向它，它不指向任何人。**改一处，两边同时变。**

替换了 world 里的 8 处重复实现：

```
meanDensity / surfaceGravity / escapeVelocity / stellarLuminosity
orbitalPeriod / orbitalVelocity / centrifugalRatio / buildingHeightLimit
```

### 为什么公式库那边不换成函数

公式库的公式是 **mathjs 表达式字符串**（`'G * M / R^2'`），不能调函数。
所以「函数 + 字符串」必然是两份文本 —— **这时候靠断言把它们钉在一起**：

新增 `test/core-physics-parity.mjs`（25 项）：
- 逐项验证「函数值 == 公式库 expr 值」
- **改参数再验一次**（火星/木星/虚构星）—— 单点一致可能是巧合，形式相同才会继续一致
- **已知物理事实做锚**（地球重力 9.8、逃逸 11.2、公转 365.25 天、太阳光度 = Lsun）
  —— 否则两边同时写错时对账仍会通过

### 新增 `test/world-formula-consistency.mjs`（28 项）

守 `world` 与公式库的逐项对账，含一条**反向对照**：

```
用默认 strength=2e8 会得到 7.54 km ≠ world 的 4.9 km
→ 证明这条对账真的能抓到不一致
```

### world 输出新增两段（层二：推导可追溯）

**①【推导链】** —— 每个数从哪来：

```
表面重力  = G·M/R²  ← G=6.6743e-11, M=5.9722e+24, R=6.3710e+6
最大山高  = strength/(ρ·g)  ← strength=1.3e8 Pa（由 α 推出）
⚠ strength 不是通用常数：地球花岗岩约 1.3e8，公式库默认 2e8 会算出 7.54 km
```

**②【接着往下推】** —— 这些值能喂给公式库的哪些下一步：

```
生物体型  formula="kleiber" overrides={m: <体重kg>}
飞行可行  formula="lift_force" overrides={density:..., velocity:..., wing_area:...}
          → 这个重力下要多大的翅膀（g=9.82 已决定所需升力）
结构极限  formula="buckling_euler" ...
★ formulas query="sys" / query="sys:compound"
```

这是「耦合」的兑现处：**world 只是第一层，输出可直接作为公式库的输入**。

### 测试里抓出我自己的一个错

`centrifugalRatio` 的地球值我第一版断言写 0.034，实算 **0.00345**（差 10 倍）。
校验方法：赤道自转线速度 ωR = 464.7 m/s（应 465），
则 v²/(Rg) = 465²/(6.371e6×9.82) ≈ 0.00345。

**这正是这条测试的价值：它对账的是「我的记忆」与「实现」。**

### 明确不做的：层三

**不让 world 变成「复合路径的一次执行」。**
理由：复合路径的定位是「给人看的路线」，不是「给机器执行的程序」。
硬做会把 world 变成僵化流水线，失去按需计算的灵活性。

### 状态

| 指标 | 之前 | 之后 |
|---|---|---|
| 测试 | 115 套 / 5766 项 | **117 套 / 5819 项** |
| world 输出 | 3496 字符 | **4519 字符**（含推导链与衔接） |

公式数不变（669）—— 这一批改的是**结构**，不是内容。

---

## [2.3.20] — 2026-11-10

缺口分析的 P3~P5 三批：**日常生产（23 条 + 地质 + 失稳）**。

### P3：日常生产链 8 条 —— 前工业社会的真实成本

已有工艺公式全在金属/窑炉/化工（重工业）。但普通人一生接触最多的是**纺织**。

本批的统一单位是「**人日**」—— 让不同行业可比，这是核心设计。

| 公式 | 关键结论 |
|---|---|
| `spinning_labor_per_kg` | 1 kg 羊毛 = **30 人日**；一件外衣 60~90 人日（一个人三个月） |
| `weaving_labor_per_meter` | 一匹布的纱 150 人日、织 30 人日 → **纺占 83%** |
| `copying_labor_per_book` | 抄一本 300 页书 **53.6 人日**，而纸本身只要 0.6 人日 |
| `paper_labor_per_sheet` | **贵在抄不在纸** —— 这解释了为什么印刷术比造纸术影响大 |
| `salt_preservation_need` | 腌 1 吨肉需 **150 kg 盐** —— 盐是战略物资的定量根据 |
| `brick_firing_fuel` | 1.5 万块砖需 **18 吨柴** —— 砖房为何是奢侈品 |
| `lime_plaster_need` | 100 m² 抹灰需 **850 kg 石灰** |
| `smoking_drying_capacity` | 熏房日处理 16.7 kg —— **秋杀旺季的瓶颈** |

**最有价值的一条推论**：纺纱占纺织链 83%（150 vs 30 人日）——
这正是「工业革命的第一个突破是纺纱机而不是织布机」的量化原因。
（飞梭先出现，反而造成「纱荒」，才催生珍妮机。）

### P4：地质速率 10 条 —— 世界的时间深度

| 公式 | 关键结论 |
|---|---|
| `erosion_rate_denudation` | 活跃山地 **3.7 mm/年**、低地 **0.037 mm/年** |
| `mountain_lifetime` | 1000m 山无抬升 → **200 万年削平**；抬升>剥蚀时「寿命」为负 |
| `soil_formation_time` | **1 cm 表土 500 年**、30 cm 耕作层 **3000~15000 年** |
| `delta_progradation_time` | 大河三角洲 **千年尺度**形成 |
| `coastal_erosion_rate` | 软岩比花岗岩快 **100 倍** |
| `groundwater_recharge_time` | 深层含水层 **100 年换水**；沙漠深部是化石水 |
| `sediment_trap_efficiency` | 库容/来沙=10 → 拦 **91%** |
| `reservoir_life` | **大水库只 12.5 年就淤满**（残酷但真实） |

**最有价值的一条**：成土速率 0.02~0.1 mm/年，而**耕作侵蚀可达 1 mm/年**（快 10~50 倍）。
这就是「土壤是 mining 不是 farming」的定量根据，也是「古代文明为何因土地耗尽而崩」的解释。

### P5：社会失稳 7 条 —— 最容易写错的一类

这批**没有物理锚**，所以每一条都在 desc 里明确声明「**不是预测**」，
测试里还有一条专门的断言守着这个要求。

| 公式 | 关键结论 |
|---|---|
| `subsistence_pressure` | **「刚好够」是最危险的状态**（农业波动 ±10~20% 是常态） |
| `tax_burden_stress` | 税率高低本身没意义 —— **要看税占剩余的多少** |
| `grievance_accumulation` | 第一年只有 26%（可忍）、**第三年 59%**、第五年 78% |
| `revolt_organization_threshold` | 缺组织起不来 —— **这就是为什么起义都有宗教/宗族色彩** |
| `elite_overproduction` | **王朝崩溃最稳定的一条模式**：想当官的人 / 官缺 > 2 就危险 |
| `legitimacy_decay` | 威信自己衰减：承平 50 年剩 37%，灾荒时快 5 倍 |
| `repression_cost_ratio` | 比值 <1 压不住；但**赢了镇压可能输掉财政** |

**最有解释力的一条**：「精英过剩」与「农民困苦」是**两个独立机制**——
前者靠上升通道堵塞，后者靠生存压力。**两者叠加时王朝才会真正崩。**

### 明确不做的一条

**不做「王朝寿命预测」。** 历史周期律是描述不是公式 ——
把它做成 expr 会给出「这个王朝还剩 87 年」这种荒谬的精确。
测试里有一条断言守着「全库不存在 dynasty_life / collapse_year 类公式」。

### 状态

| 指标 | 之前 | 之后 |
|---|---|---|
| 公式库 | 646 | **669** |
| 体系步数 | 252 | **259** |
| 测试 | 114 套 / 5681 项 | **115 套 / 5766 项** |

---

## [2.3.19] — 2026-11-10

按缺口分析的 P0~P2 补第一批：**过程配方 + 瘟疫饥荒 + 营养生命表**。

### P0：过程配方（不需要新公式，只需要有人写模板）

缺口分析的核心结论是：**过程类缺口 80% 是「没人写模板」，不是「能力不够」**。
所以我先跑实测确认 `ode` 能做 SIR，然后写了 `recipe-process` 一节（2965 字符），
五份可直接抄的模板：

```
一、瘟疫时程      ode 双状态，at:[10,20,30,40,60,90] 直接给「第几周爆发」
二、人口年表      recurrence 带内禀减速（logistic）
三、资源枯竭      存量-流量 + EROI 下降
四、债务螺旋      i 与 g 的比较决定命运
五、技术扩散      logistic + 临界质量 1/⟨k⟩
```

三组 R0 的对比是最有价值的（实跑数据）：

```
R0=2  峰值第 60 期、峰值 14%  ← 慢，社会有时间反应
R0=3  峰值第 40 期、峰值 30%
R0=6  峰值第 20 期、峰值 49%  ← 快到来不及做任何事
```

### 修了一个真能力缺口：`recurrence` 缺内置期数变量

写「资源逐年枯竭」时实测报 `Undefined symbol n` —— 而**所有「每期变化的量」都依赖它**。

排查后确认：求值域里只注入 `initial` 的变量，没有期数。已加内置 `n`（从 1 开始，用户在 initial 里自定义时以用户为准）。

```
  修前：R-2000/(1+0.03*n)  → Undefined symbol n
  修后：期1 → 98058｜期6 → 89117｜期12 → 79763
```

**这个缺口的价值不在「多一个变量」，而在「过程建模最常用的一类式子之前根本写不出来」。**

### P1：瘟疫与饥荒 8 条

| 公式 | 关键结论 |
|---|---|
| `epidemic_doubling_time` | R0=3 → **3.5 天翻倍**；R0=6（天花）→ **1.4 天**（一个月 100 万倍） |
| `herd_immunity_fraction` | R0=12（麻疹）→ 需 **92%** 免疫 |
| `quarantine_effectiveness` | 每天识别 5%（隐性感染）→ **只拦住 30%** |
| `starvation_survival_time` | 体脂 15kg 撑 **48 天**；5kg 只 **16 天** —— 胖子活得久是数学 |
| `famine_excess_mortality` | 缺口 30% → 死 6%；**缺口 70% → 死 17%**（超线性） |
| `crop_failure_threshold` | 储备 300 把灾年门槛从 **9% 抬到 36%** —— 这就是「三年储备」的意义 |

### P2：营养与生命表 7 条

**本批最重要的一条是认知纠正：**

```
  「古人平均活 35 岁」的真相 ——
  IMR=30%、成人余命 60 → e₀ = 42.1 岁
  但活到 60 岁的仍有 23%（每 4 个里有 1 个）
```

**所以「古代没有老人」是错的。** 老人是少数但绝对存在，足以承担经验传承。
反过来，若战乱使成年风险升到 0.05/年，活到 60 的只剩 **4.5%** —— 那时社会才会「失忆」。

其余几条：

| 公式 | 关键结论 |
|---|---|
| `maternal_mortality_risk` | 生 6 次、每次 1% → 终生风险 **5.9%**（每 17 个母亲死 1 个） |
| `protein_energy_malnutrition` | **取短板不取平均** —— 热量够但缺蛋白仍会得夸希奥科病 |
| `micronutrient_deficiency_risk` | 坏血病/脚气/碘缺乏的「缺多少会出事」 |
| `food_stock_days` | 1 吨粮养 100 人 **15.9 天**；「万石粮」= 600 吨 ≈ 百天 |
| `water_survival_time` | 沙漠劳动 **13 小时**就不行了 —— 缺水比缺粮快两个数量级 |

### 数字自查

- `survival_to_age` 我第一版写「活到 60 岁 31%」，实算 **23%**（已改）
- `micronutrient_deficiency_risk` 我把 1−e^(−0.2)=18% 误读成「风险 82%」（已按实算改正并补了说明）
- `life_expectancy_from_imr` 42.2 → **42.1**

### 状态

| 指标 | 之前 | 之后 |
|---|---|---|
| 公式库 | 631 | **646** |
| help 节 | 26 | **27**（新增 recipe-process） |
| 测试 | 113 套 / 5603 项 | **114 套 / 5681 项** |

---

## [2.3.18] — 2026-11-10

补**复合路径（compounds）**—— 这是「把公式连成体系」这件事的最后一块。

### 它解决什么问题

22 条链各自只覆盖一步到十几步。但真实推演里最难的**不是算某一步，而是跨 4 条链**：

```
  「有铁矿」能不能变成「有帝国」？
  材料链 → 产能链 → 财政链 → 军事链
```

这些路径在图上**本来就连通**（图直径 5 跳、单一连通分量），但读者要自己一段段拼。
现在登记下来了：

```
  formulas query="sys:compound"               → 7 条复合路径清单
  formulas query="sys:compound:mine-to-empire" → 逐跳展开，含接点公式与说明
```

### 7 条路径

| id | 路线 | 回答什么 |
|---|---|---|
| `mine-to-empire` | 材料→产能→财政→军事 | 「有铁矿」能否变成「有帝国」 |
| `water-to-army` | 水利→食物→财政→军事 | 灌溉能力最终能养多少兵 |
| `info-to-capacity` | 信息→财政→产能 | 治理半径决定产能上限 |
| `material-to-fly` | 材料→结构→交通 | 这个世界的材料能否造出飞行器 |
| `energy-to-output` | 能源→产能 | 产量瓶颈卡在燃料还是工艺 |
| `quantum-to-industry` | 量子→信息控制→产能 | 能否做出电子工业 |
| `queue-to-output` | 排队→产能 | 再加一个人有没有用 |

### 设计决定：只登记「经过哪几条链」，不复制公式与参数

```
  复制 → 公式改了、链条调整了，复合路径不跟着变 → 必然漂移
  引用 → 每次从 FORMULA_SYSTEMS 现查 → 永远与代码一致
```

所以一条路径只写 `via`（链的顺序）+ `hops`（每跳用哪个接点作为提示）+ `purpose`。
具体参数去查那条链。

### 最关键的一条：不许登记假路径

第一版我写了 `sys-climate → sys-food`（用 `gdd_accumulated` 当接点），
**实测发现这两条链之间根本没有任何真实接点** —— 那条路径是我拼出来的。

所以 `traceCompound` 每次都回到 `FORMULA_SYSTEMS` 现查证据，依次尝试：

1. 本链声明的 `bridges`（且接点公式必须真在目标链的步骤里，否则是死链）；
2. 对方链声明的 `bridges`（反向）；
3. 两链 `steps` 里的**共用公式**（弱一些但也是真实连接）。

三条都不成立就判 `ok: false`。

测试里还加了一条**反向对照**：构造一条不存在的路径（`sys-astronomy → sys-military`），
`traceCompound` 必须报断。若实现里漏了判断永远返回 true，这条会红 ——
否则第 3 节的全部「每跳连通」断言都会假通过。

### 顺手删掉的假路径

`civ-sustainability`（光→气候→食物→财政）—— 气候与食物之间没有接点，
按上面的规则**直接删掉，不是硬凑一个**。假关系比没有关系更糟。

### 状态

| 指标 | 之前 | 之后 |
|---|---|---|
| 复合路径 | 0 | **7** |
| 测试 | 112 套 / 5569 项 | **113 套 / 5603 项** |

公式数不变（631）—— 这一批加的是**组织方式**，不是新公式。

---

## [2.3.17] — 2026-11-10

补化学工程单元操作 11 条。这批回答的是**「能不能量产酸、碱、药」** —— 之前库里只有实验室化学。

### 缺口：23 条化学公式全是「实验室」，没有一条「工厂」

```
  已有：摩尔、浓度、滴定、pH、溶度积、能斯特、阿伦尼乌斯、吉布斯能
  没有：反应器尺寸、转化率、传质、萃取级数、精馏板数、吸附穿透、干燥
```

区别不是「多几条」，而是能不能回答：

```
  实验室问题：这杯溶液 pH 多少（已有）
  工业问题：  这个反应釜一天能产多少、要多大、几级萃取够（全空）
```

### 本批的组织方式：围绕「放大」而不是「单元操作名称」

化学工程的核心是 scale-up，而放大问题的三条主线是：

```
  停留时间 τ = V/Q       → 决定装置**体积**
  级数（萃取/精馏板）     → 决定装置**高度**
  传质系数 K·a           → 决定设备能多快达到平衡
```

所以 11 条全按这三条组织。

### 新增 11 条，最实用的六条

| 公式 | 关键结论 |
|---|---|
| `reactor_conversion_first_order` | **指数饱和**：kτ=3→95%、kτ=6.9→99.9% —— 「最后几个百分点最贵」 |
| `cstr_conversion` | 同 kτ 下 **75% vs 95%** —— 返混的代价，工业用多釜串联的原因 |
| `distillation_min_stages` | α 2.2→1.2，板数 **7.5→32（4.3 倍）**；α→1 时发散=共沸物蒸不出来 |
| `extraction_stages` | K_D 0.5→5，级数 **11.4→2.6** —— **选对溶剂比多加级数重要** |
| `crystallization_supersaturation` | **过饱和度越大晶体越细**；想要大晶体必须慢冷却（数天到数周） |
| `heat_exchanger_area_chemical` | **放大困境**：放热 ∝L³ 而面积 ∝L² —— 体积放大 10 倍时单位体积散热降到 1/2.15 |

### 放大困境：本批最有价值的一条

```
  反应放热量 ∝ L³，换热面积 ∝ L²
  → 放大后单位体积的散热能力按 L 下降
  → 「小试能控温、中试就飞温」不是操作问题，是几何决定的
```

而放热剧烈的反应（硝化、氧化、聚合）**放大时最危险** —— 这正是化工事故的典型模式。

### 四处数字自查（全部是我写错的）

| 位置 | 我写的 | 实算 |
|---|---|---|
| Fenske α=2.2 | 4.1 板 | **7.5 板** |
| Fenske α=1.2 | 12.8 板 | **32.3 板** |
| 放大 10 倍时 ΔT | 需升到 100K | **21.5K**（我把 10 倍线性放大误当 100 倍体积放大） |
| Fenske 两端各提一档 | +5.84 板 | **+6.08 板**（两端同时提纯是**平方效应**：A·B 涨 121 倍，不是 11 倍） |

最后一条本身值得记：**「纯度提高一个数量级 → 板数 +ln10/lnα」只对一端成立**；
两端同时提纯时是 ln(121)/lnα。

### 采样器又补一层

`extraction_stages` 的四个浓度参数被采样器全填成 0.1（log(0/0)）。已在采样器里加
`initial_ratio/final_ratio_target/equilibrium_ratio/distribution_ratio` 的微调，
与之前的 `hot_`/`cold_`/`h_in`/`cutoff_ratio` 同一机制。

### 状态

| 指标 | 之前 | 之后 |
|---|---|---|
| 公式库 | 620 | **631** |
| 体系步数 | 247 | **252** |
| 测试 | 111 套 / 5512 项 | **112 套 / 5569 项** |

---

## [2.3.16] — 2026-11-10

补流体力学与空气动力 13 条。这批回答的是**「能不能飞、船能多快」** —— 之前库里根本答不了。

### 缺口：能算「水多深压多大」，算不了「这东西能不能飞」

```
  已有（10 条）：静水压、浮力、流量、雷诺数、弗劳德数、达西损失、泵功率、孔口出流
  没有：伯努利、升力、阻力、边界层、Stokes 沉降、马赫角、波阻
```

### 本批的主轴：两种阻力必须分开

```
  压差阻力  ∝ v²   高速主导（drag_force）
  粘性阻力  ∝ v    低速主导（viscous_drag_stokes）
```

这不是「同一公式的两个近似」，是**两种不同的物理机制**。混用会得出「船越快越省力」这种荒谬结论。
所以测试专门验这两条标度：速度翻倍时，压差阻力必须 ×4、粘性阻力必须 ×2。

### 新增 13 条

| 公式 | 关键结论 |
|---|---|
| `stagnation_pressure` | 动压 q=½ρv² —— **所有气动力 ∝ v²**，v=100m/s 时 q≈6125Pa |
| `drag_force` | C_D 量级：流线型 0.04~0.1、球 0.47、平板 1.28、**鱼 0.01** |
| `viscous_drag_stokes` | 低速 ∝ v；**沉降速度 ∝ r²** —— 粗砂瞬沉、黏土悬浮数天 |
| `terminal_velocity_sphere` | 1mm 砂 3.6 m/s；**1µm 黏土 3.6e-6 m/s（1 米深要 77 小时）** |
| `lift_force` | 升力 ∝ v² —— **人力扑翼机要 700W 持续输出，人能维持的只有 200~400W** |
| `wing_loading_stall_speed` | **放襟翼不是为了升力大，是为了失速速度低**（C_Lmax 1.4→2.5 降 25%） |
| `lift_to_drag_ratio` | 信天翁 20~25、滑翔机 40~60、客机 17、**昆虫 1~3** |
| `induced_drag` | **升力的代价是平方级的**；AR 越大越省 →「只算型阻的 L/D 会高估 2~5 倍」 |
| `boundary_layer_thickness` | δ ∝ √x；**高尔夫球凹坑的原理**：主动造湍流反而减总阻力 |
| `mach_angle` | M=2 → 30°、M=5 → 11.5°；音爆的来源 |
| `wave_drag_coefficient` | **立方律**：ΔM ×1.5 → 波阻 ×3.4。「音障」不是声音的墙，是阻力暴涨 |
| `reynolds_transition` | 1mm 虫 Re=10（世界像蜂蜜）、100m 船 Re=1e9 |
| `bernoulli_pressure` | ★ 顺带纠正一个常见误用：两纸相吸需要卷吸解释，不能简单套伯努利（它只在同一流线上成立） |

### 一处必须反算的系数

`wave_drag_coefficient` 第一版我随手写了系数 20，算出 M=0.9 时 C_Dw=0.0675，
而文献量级是 0.02 —— **差 3.4 倍**。用「M=0.90 时 C_Dw≈0.02」反算得 **K=5.93**，
并验证立方律比值 3.375 与「0.85→0.90 涨 3.4 倍」一致。

这正是本项目反复强调的那条：**经验式的系数不能拍，要拿锚点反算。**

### 两处手算错误（都被测试抓到）

- `Re = 0.01×1e-3/1e-6` 我算成 0.01，实为 **10**（把速度与长度都记成 1e-3 了）
- 「微观与宏观差 11 个数量级」实为 **8 个**（1e9 ÷ 10）

### help 归属修正

流体内容一开始被我误加进 `d-thermal`（热机节），已按行号移到 `d-fluid`，
并把该节标题从「工程·流体与管路」改为「**工程·流体与气动**」——
否则按「升力」「飞行」查 help 会命中一个标题里没有这些词的节。

### 状态

| 指标 | 之前 | 之后 |
|---|---|---|
| 公式库 | 607 | **620** |
| 体系步数 | 239 | **247** |
| 测试 | 110 套 / 5459 项 | **111 套 / 5512 项** |

---

## [2.3.15] — 2026-11-10

补热机循环 11 条。这批的价值不是「多了几个效率公式」，而是**把卡诺从「唯一答案」降回「上限」**。

### 缺口：库里有 17 条热力学，但全是「物性」不是「循环」

```
  已有：理想气体、热容、潜热、导热、卡诺效率、卡诺 COP、熵变
  没有：Rankine、Otto、Diesel、Brayton、联合循环、实际制冷 COP
```

后果很直接：**卡诺只是天花板，而真实机器从来达不到它。**
只有引入循环形式，才能回答「这台蒸汽机效率 8% 是差还是已经接近极限」。

### 本批最重要的结论：两条技术树从这里分叉

```
  卡诺/Rankine   效率只由**温度**决定    → 提效率必须提蒸汽温度（材料问题）
  Otto/Brayton   效率只由**压缩比**决定  → 提效率必须提压缩比（爆震/结构问题）
```

这个区别不是设计偏好，是**公式结构决定的**。所以测试直接验结构性质：
改温度时 Otto 效率必须不变、改压缩比时 Rankine 效率必须不变。这比验数值更能守住真正的知识。

### 新增 11 条

| 公式 | 关键结论 |
|---|---|
| `rankine_efficiency` | 3MPa 饱和算例 **34.4%**（同温限卡诺 39.6%，达到 87%） |
| `otto_efficiency` | r=8→56.5%、r=10→60.2%；**公式里没有温度项** |
| `diesel_efficiency` | 优势是压缩比能到 18，代价是**rc 越大效率越低**（rc=3 时 58.9% < rc=1.5 时 65.6%） |
| `brayton_efficiency` | 优势不在效率而在**功率密度**（无往复件）—— 喷气式的基础 |
| `combined_cycle_efficiency` | 60% 不是提高单机，是**用燃机废热再驱动汽轮机**；高于任一单机但低于两者相加 |
| `condenser_vacuum_gain` | **「把排气冷下来」与「把蒸汽烧热」等价** —— 冷却塔不是为环保，是为真空 |
| `refrigeration_cop_real` | 空调 COP≈18、冷冻≈3.6 —— **同一台机器差 5 倍**，只因温差 |
| `heat_pump_cop` | COP_供暖 = COP_制冷 + 1；室外 −10℃ 时骤降（热力学决定） |
| `cooling_load` | **渗透热往往与围护热同量级** → 「密封门窗」比「加厚墙」更有效 |
| `thermal_storage_capacity` | 水比热是岩石 5.2 倍 —— 蓄热用水是数值决定的；一次相变≈升温 80K |
| `rankine_reheat_gain` | 再热不只是提效率，更是**防止末级叶片被水滴打坏** |

### 修掉的采样陷阱（这次改的是采样器，不是公式）

`formulas-all.mjs` 用描述关键词填参数，导致三处 non_finite：

```
  condenser_vacuum_gain   三个温度全填 300 → 分母 0
  diesel_efficiency       cutoff_ratio 填 1 → 分母 (rc−1)=0
  rankine_efficiency      三个焓全填 10 → 分母 0
```

前两批我靠改描述绕开，但这是治标：**采样器不知道「这几个参数必须不同」**。
这次在采样器末尾加了一层按参数名的微调（`hot_`→773、`cold_*_old`→373、
`cutoff_ratio`→2、`h_in`→2.8e6…），并把理由写进注释。
以后再遇到同类失败，应改这一层，而不是逐条迁就描述。

### 数字自查

引用的效率值我先全部手算过一遍，抓出 6 处偏差（Diesel rc=2 是 63.2% 不是 63.1%、
Brayton π=30 是 62.2% 不是 62.4%、γ=1.33 时 52.4% 不是 54.9%…），已逐条改正。
唯一无法手算的 Rankine 用了完整算例核对：h₁=2803、等熵膨胀到 0.005MPa 时 x₂=0.721、
h₂=1886、h₃=141 → 34.4%。

### 状态

| 指标 | 之前 | 之后 |
|---|---|---|
| 公式库 | 596 | **607** |
| 体系步数 | 232 | **239** |
| 测试 | 109 套 / 5408 项 | **110 套 / 5459 项** |

---

## [2.3.14] — 2026-11-10

补分布矩与可靠性 11 条。这批不是「再加一类公式」，而是补 `dist` operation 的**分布缺口**。

### 缺口在哪

`dist` 只支持 normal / binomial / poisson / exponential 四种。而冷战到千禧年
工程与可靠性最常用的另外几种**连基本矩都算不出来**：

```
  Weibull      疲劳/寿命分析的标准分布（k 是它的全部价值）
  对数正态     收入、粒径、修复时间 —— 乘法过程的结果
  卡方         方差检验、拟合优度
```

### 分工：这批与 dist 不是重复

```
  dist      → 某一点上的概率密度/累积（需要完整参数）
  本条一批  → 这个分布长什么样（均值/方差/中位/失效率/存活率）
```

即：**先用这批判断该用哪个分布、参数大概多少，再用 dist 算点值。** 分工写进了 desc。

### 新增 11 条

| 公式 | 关键结论 |
|---|---|
| `weibull_reliability` | **t=λ 时恒有 36.8% 存活**（与 k 无关）—— 这才是「特征寿命」的定义 |
| `weibull_failure_rate` | 浴盆曲线**不是一条曲线，是三段不同的 k** |
| `weibull_mean_life` | 均值永远 < 特征寿命（k=2 时只有 0.886 倍） |
| `lognormal_median_vs_mean` | 均值/中位 = exp(σ²/2)，**必然 ≥1** —— 「平均收入」为何无描述力 |
| `lognormal_mean` / `lognormal_variance` | 方差含两个指数项，**比均值敏感得多**（σ 1→2，均值 ×4.5，方差 ×627） |
| `poisson_mean_variance` | E=Var，真正的用途是**模型选择**：方差≫均值即有聚集 |
| `binomial_mean_variance` | 相对误差 ∝ 1/√n —— 「10 个里 7 个痊愈=70%」经不起追问 |
| `exponential_mean_life` | 无记忆的真正含义：旧的不比新的更容易坏 |
| `chi_square_mean_variance` | E=k，Var=2k；用于「偏差是否只是随机波动」 |
| `coefficient_of_variation` | 唯一能跨单位比离散度的指标：50±5 与 500±50 都是 0.1 |

### 最实用的两条推论（写设定时能直接用）

**① 维护策略只看 k：**

```
  k<1  早期失效  → 换新的反而更容易坏，「磨合」比「更换」有意义
  k=1  随机失效  → 换不换一样，定期更换纯属浪费
  k>1  磨损失效  → 到点就换能避免失效，定期维护才划算
```

**② 精度门槛可以用 CV 自查：**

```
  CV<0.1  精密（需要模具与质检）
  0.2~0.4 手工常态
  「50±1g」= CV 0.02 → 这已经是量产级工艺，不是作坊能做的
```

### 体系接入

接进 `sys-decision`（决策与可靠性链）：Weibull 两条 + 变异系数 + 泊松散布检验。
链规模 228 → **232 步**，22 链不变，死链 0。

### 一处自查出来的数字错误

`lognormal_variance` 的 desc 里我先写了「σ=2 时 Var=2980」，实算 **2926.36**。
差 2% 看着无关紧要，但这正是本项目一直在防的「数字不异常但错了」——
已按实算值改正，并顺手把「差 7 倍」改成准确的「涨 627 倍」。

### 状态

| 指标 | 之前 | 之后 |
|---|---|---|
| 公式库 | 585 | **596** |
| 体系步数 | 228 | **232** |
| 测试 | 108 套 / 5355 项 | **109 套 / 5408 项** |

---

## [2.3.13] — 2026-11-09

按「把冷战到千禧年的主流学科囊括进来」的要求做了一次**学科普查**，而不是零星补公式。

### 普查发现了什么：不是「缺几条」，是整块学科空白

现有 528 条看着分布均匀，但按学科支柱一对照，缺口是断崖式的：

```
控制论   0 条   信息论   1 条（只有熵，没有信道容量）
运筹学   0 条   博弈论   1 条（只有公地悲剧）
系统工程 0 条   信号处理 0 条
量子      3 条（只有光子能量、德布罗意、氢能级）
统计物理 0 条   固体/半导体 0 条
核        12 条，全是「衰变」一侧 —— 裂变、临界、结合能全空
```

也就是说：**1900—1950 这半个世纪的主线，几乎全空**。而这正是架空世界最有杠杆的一段 ——
「能不能造出电灯、无线电、原子弹」的分水岭就在这里。

### 新增三批 45 条（合并重复后净增 44）

| 批 | 文件 | 条数 | 内容 |
|---|---|---|---|
| 一 | `formula-library-cybernetics.ts` | 14 | 控制论 4 + 信息论 6 + 信号 4 |
| 二 | `formula-library-or.ts` | 17 | 排队 4 + 库存 2 + 可靠性 4 + 决策博弈 5 + 判断 3 |
| 三 | `formula-library-modern-physics.ts` | 13 | 量子 4 + 统计固体 5 + 核 4 |
| 四 | `formula-library-social-science.ts` | 13 | 人口 4 + 网络 3 + 组织 3 + 城市与不平等 3 |

**每条都只收有闭式解的那一层。** 这条判据压掉了大量候选：
线性规划（需单纯形迭代）、薛定谔一般解、能带结构计算、卡尔曼滤波（需矩阵先验）
—— 它们做成一条 `expr` 只会给出「看似精确的错数」，这正是本项目一直在打击的。

### 这批公式的价值不在算式（都只有一两行），在它们推翻的直觉

```
人多一倍不是慢一倍            ρ 从 0.9→0.95，负载 +5.6%，等待 ×2.1
检测阳性不是有病              1% 发生率 + 90%/90% 检测 → 阳性后只有 8.33%
多备冗余不是更安全            0.9 单件备 2 份 → 0.99；备到第 4 份已无收益
欠阻尼不是更快                又冲又慢：ζ=0.3 时超调 37% 且建立时间是 ζ=0.9 的 3 倍
加增益不是更准                延迟卡死上限 K_max ≈ 1/(τ·ω)，加增益只会自激
电子在导线里不是「跑过去」     铜里漂移速度约每小时 14 厘米，亮灯是场建立了
铁不是随便一种金属            比结合能峰值在 Fe-56，所以往它走就放能，两边都是
```

### 建了 4 条新体系链（18 → 22）

新公式若只是孤立条目，等于没加。所以补了 4 条链，判据与前 18 条一致 —— 按**推演目的**分：

```
sys-info-control   信息与控制  信道容量→采样→反馈校准（「能传多远、能控多准」）
sys-decision       决策与可靠性 赔率→概率→冗余→可用度（「该不该做、做不做得成」）
sys-quantum        量子与固体  黑体→能带→器件→核（「能碰到物质的哪一层」）
sys-queue          排队与产能  负载ρ→等待→库存（「这个作坊够不够用」）
```

体系规模：**22 链 / 228 步 / 45 个接点**，死链 0。

### 过程中修掉的四个真错误（都是我的，不是环境的）

| # | 错误 | 怎么发现的 |
|---|---|---|
| 1 | `log_base` 在公式求值路径里不存在（只有 `log(x, base)`） | 全批 4 条一次全报 `unknown_symbol` |
| 2 | 劳森判据漏了反应率 ⟨σv⟩，算出 0.0049（差 22 个数量级） | 结果量级明显不对 |
| 3 | 临界质量的形式错了：实算是 ∝ρ 不是 ∝1/ρ²，且比真实小 29 倍 | 用真实锚点（U-235 52kg）反算发现的 |
| 4 | 带隙把 eV 与 J 混用，GaN 的 3.4eV 被写成 5.5e-19 J（差 1.6 倍以上） | 对照表逐行验证 |

第 3 条最值得记：我原本把公式命名为「临界质量估算」，断言「密度翻倍 → 质量 ÷4」，
但实算是 ∝ρ。查证后确认**是我的物理推导错了**，不是实现错了。于是改名为
「临界半径的量级下界」，并在 desc 里明写「算得 1.8kg 而真实 52kg，差 29 倍，
差的是几何泄漏与中子能谱」。**把偏差写出来，比假装精确更有用。**

### 一处必须合并的重复
