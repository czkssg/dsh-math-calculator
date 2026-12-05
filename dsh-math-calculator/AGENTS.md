# 开发规则（接手前必读）

> **先读这份**：[docs/项目状态总结_2026-11-12.md](docs/项目状态总结_2026-11-12.md)
> —— 一份文档说清「已实现什么、还没实现什么、为什么」。

## 一、开工前先查开源社区（硬门槛）

> 用户明确指令（2026-11-12）：
> **以后编写或者开工前，无论是什么功能，任何一个功能开工前，先查开源社区。**

**流程四步，缺一不可：**

```
① 查      npm registry + GitHub + 领域标准（如 UCUM / QUDT / GeoJSON）
② 评估    依赖数 / 包体积 / 停更风险 / 许可兼容 / 能否只引子包
③ 记录    选型理由写进对应规划文档（不只在对话里说）
④ 开工    前三步做完才能动 src/
```

**为什么是硬门槛**：这个项目已经用三次返工证明了手写更容易错——

| 手写的 | 开源早有的 |
|---|---|
| `traverse` + `findCycles`（含上游方向 bug） | `graphology` 的 components/dag/shortest-path |
| 地形绕障寻路（计划中） | `@turf/turf` 的 `shortestPath` |
| 复合单位三次补丁 | `@lhncbc/ucum-lhc`（通过 UCUM 官方测试） |

完整细则见 [docs/开工前先查开源.md](docs/开工前先查开源.md)。

## 二、三条不可违反的输出性质

1. **可信度标签**（`[精确]`/`[标度]`/`[量级]`/`[仅方向]`）必须保留——它们是结论强度的声明
2. **不猜**——判据由调用方给（`sanity:{max,min,expect,note}`）
3. **`result` 是数据通道**——提示走 `notice`

## 三、改完必跑的三件事

```bash
npm run build      # 编译
npm run doccheck   # 注释覆盖（大段插入后必跑，否则 JSDoc 被挤掉）
npm run preflight  # 自检（版本三处一致、清单声明等）
```

全量测试：`npm run test:report`——逐套运行并写出 `test-v3/test-report.json`（AI 可直接读：
逐套项数、总数、失败清单、最近运行时间）。改过 `src/` 必须先 `npm run build`。
旧 `run-all-tests.mjs` 在部分环境会撞 `spawn EPERM`；以 `test:report` 为准。
**全量测试交子代理执行**，主 AI 不自己跑；子代理只回报 `summaryText`（套件数 / 项数 / 全绿与否）、失败清单与 `test-report.json` 的 `generatedAt` 与路径，**不贴原始日志、不把完整 JSON 明细读进主上下文**（会大量消耗上下文）。

## 四、已知的坑（都踩过）

| 坑 | 表现 | 正确做法 |
|---|---|---|
| 注释里写 `+-*/` | `*/` 提前闭合块注释，整段编译失败 | 用文字描述正则，不写字面量 |
| 模板字符串漏结尾反引号 | TS1005 `';' expected`，报错行号≠出错位置 | 插入后立刻 build；用 `npx tsc --noEmit` 看第一个错 |
| 大段插入挤掉 JSDoc | `doccheck` 红 | 改完立刻跑 doccheck |
| `git add -A` | 把用户私有文件提交进去 | 永远只用显式文件列表 |
| Python 改 TS 含 `\n` 的字符串 | 转义被吃掉，文件损坏 | 用 `edit` 工具，或先写脚本文件再执行 |
| 测试用共享 `DSH_MATH_CALC_HOME` | 套件互相污染 | 每套件独立临时目录 |
| 只测一边 | 「该拒绝的拒绝了」但「该放行的也拒了」 | 每条断言成对：拒绝 + 放行 |
| **`JSON.stringify(undefined).slice()`** | 抛 `Cannot read properties of undefined`，**测试自己崩**，看起来像产品缺陷 | 用 `String(x ? JSON.stringify(x) : 'ok')`；**本项目已犯三次**（R49/R52/R53），写断言时先判空 |
| **短别名拆掉长词** | 加了 `石` 别名后，`1 石炭 to MJ` 被拆成 `1 cndan炭` → 语法错 | 别名匹配要判**后边界**：别名后紧跟汉字时说明它只是长词的一部分，跳过 |
| **一个 try 包多条注册** | `createUnit('AU'…)` 抛了，后面 `tce` 静默消失；单独注册却成功 | 批量注册**逐条 try**，一条失败不影响其它 |
| **单位别名表与数据表不同步** | `units.json` 459 条带中文别名，手写别名表只有 172 条 → 实际只有 78 条能通 | 从数据表**自动生成**映射，别维护两份；用 `unit-coverage` 守护覆盖率 |
| **中文单位直接映射到 SI 基准** | `担`（50 kg）映射成 `kg` → `1 担` 算成 `1 kg`，**差 50 倍** | 中文名注册成合成名（`cz<hash>`）并带 factor；直接映射基准会丢因子 |
| **提示词承诺未验证** | 写「`1 kn` 一定行」，实际 `kn` 不存在 → AI 照做必失败 | 提示词里的每个例子都要有守护测试（`unit-symbols`） |
| **改文件顺手改了行尾** | `src/detector.ts` 本是 LF，按「src 都是 CRLF」的假设写回，整文件 684 行全变，`git diff` 从 3 行膨胀到 1500 行，改动无从审阅 | 改已有文件前先 `git show HEAD:路径 \| python -c "…"` 数 `\r\n`；本仓库行尾并不统一（`dispatch.ts`/`tool.ts`/`CHANGELOG.md` 是 CRLF，`detector.ts`/`triage.ts`/`help.json`/`*.mjs` 是 LF） |
| **内核输出 Infinity/NaN** | `json.dumps` 默认写裸 `Infinity`/`NaN`，JS 的 `JSON.parse` 不接受 → 整条响应被丢弃，调用方只能等到 30 s 超时，看起来像内核卡死 | 内核写 stdout 前统一过 `_json_safe`（inf/nan → null）并 `allow_nan=False`；`numeric` 只放有限值；另注意 `str(float('inf'))='inf'` 是字符串，`_json_safe` 对字符串不生效——计算函数须自行 `np.isfinite` 检查（否则 linalg det/norm/svd 溢出会吐裸 `inf` 字符串，守护 r169） |
| **注入消息手写形状** | `agent/pre-step` 里手写 `{ id, role: 'system', content, source:{kind:'system'} }`；宿主持久化成 `user/message` 时按 role 硬校验 → **整份会话打不开**，5 个日志 37 条记录报废，且提示语里看不出是插件干的 | 一律用宿主 `createUserMessage({content, source})` 构造，`source.kind` 带插件命名空间 + `revision`；幂等从已提交历史数（`injectionUsage(messages)`），不靠进程内 Map；`catch` 必须留痕并降级返回 decision。守护：`test-v3/r159-injection-contract.mjs`；全量会话校验 `npm run verify:sessions`（277 会话逐条验契约）|
| **scipy 的 Bounds 不接受 None** | `_opt_bounds` 缺省返回 `(0, None)`，`Bounds(ub=[None])` 让 HiGHS 抛 `Model error`，整数规划**全部**不可用（压测第十批才发现，之前测试都给过显式 bounds） | 缺省用 `np.inf`（不是 `None`）；传给 `Bounds` 前统一 `None → ±inf`；守护 `test-v3/r160-param-contract.mjs` |
| **`process.platform` 是 `win32`** | 与 manifest 的 `'win-x64'` 相拼得 `'win32-x64'`，永不相等 → 内置内核永远判 `unsupported`、静默不下载 | 平台标签先映射（`win32`→`win`）再拼 `arch`；守护 `test-v3/r170-kernel-runtime.mjs` |
| **公式 `unit` 写「%」但 `expr` 没乘 100** | `okun_law` 的 `expr` 是 `-k*(g-p)`，得 0.005，`unit` 却写「百分点」→ 读成 0.5 个百分点，**差 100 倍**；全库另有 11 条 `%` 公式，口径各不相同 | 先定口径再写 `expr`：确实要百分数就在 `expr` 里乘 100，`unit` 统一写「%（12 表示 12%，不是 0.12）」；同族双口径（`dependency_ratio` 0.5 vs `old_age_dependency_ratio` 50）在两条 `desc` 里互相点名。守护 `test-v3/r171-formula-scale.mjs` |
| **pipeline 串联两条口径不同的公式** | 上游 `inflation_from_money_growth` 给 12（百分数），下游 `purchasing_power` 的 `inflation` 要小数 0.12 → 100 元十年购买力算成 7.25e-9，`ok=true` 无任何提示 | `runPipelineSpec` 现会检查「上游百分数 → 下游小数参数」，命中时写进 `value.warnings` 与结果文本；**只警告不自动除 100**（自动换算等于替调用方猜口径）。守护 `test-v3/r172-pipeline-scale.mjs` |
| **以为 `dimension` 缺失会让金额算错** | 静态扫出 464 个 `{}` + 378 个未声明，被当成「量纲校验失效」；实测 `"3000 元"`/`"3000 USD"`/`"200 万人"`/`"10 %"` 全在**解析阶段**就 `invalid_argument`，根本进不到量纲校验 | `dimension` 只管 SI 七基量（M L T I Theta J N），货币/人数/比率没有对应维度，标 `{}` 是对的；这类量一律用纯数字传，口径写进参数 `desc`。见 `docs/公式参数口径规则.md` |
| **algebrite 求逆截断浮点** | `inv` 输出 `1.282051...` 带省略号，剥掉后只有 7 位有效数字，静默丢精度 | 含省略号时不采用 algebrite 结果，改走 mathjs 全精度；整数/有理仍走符号精确。守护 `test-v3/r173-formula-channel.mjs` |
| **打包清单与代码 import 不同步** | 内核 `_graph_planarity` 里 `import networkx`，但 runtime 打包清单、manifest `packages`、`setup-kernel` 自检都只列 sympy/numpy/scipy → 装内置内核的用户调 planarity 报 `No module named networkx`，自检却报「依赖齐全」 | 打包清单、manifest、自检探测三处同源；守护要**真调该能力**（r146 planarity），不能只测三大件的 import |
| **兜底路径压过显式配置** | `resolveKernelLaunch` 把内置 runtime 排在 `LOCALMATH_PYTHON` 之前，用户显式指定的解释器被静默忽略（排障/多版本共存全失效） | 显式环境变量优先，内置只兜底；守护 r123/r112 |
| **按阶级切份额直接当人口分位用** | `palma_ratio` 要的是「最高 10% 人口 / 最低 40% 人口」的收入份额，而 `class_income_share` 给的是「某个阶级」的份额；直接代入只在顶层阶级人口恰好占 10%、底层恰好占最低 40% 时成立，否则帕尔马算错而 `ok=true` 无提示 | 先按人口分位重切收入分布再算；人口结构不匹配时改用 `gini` / `gini_from_lorenz`。公式 desc 与 help `recipe-class` 都写明这条边界，守护 `test-v3/r174-class-distribution.mjs` |
| **通胀参数三分口径** | `inflation_from_money_growth` / `inflation_rate_from_index` / `seigniorage_max_inflation` 输出的是百分数（12 表示 12%），而 `purchasing_power` / `real_interest_rate` 的 `inflation`、`cagan_money_demand` 的 `expected_inflation` 要小数（0.12）——直连差 100 倍且 `ok=true` 无提示 | 写公式先定口径、`unit` 明写「12 表示 12%」；pipeline 靠 dispatch 的 `PERCENT_OUTPUT_FORMULAS` 点名警告、不自动除 100（R12）；Cagan 的 `alpha` 是民众对货币的信任度（2~8），`100/alpha` 是铸币税最大化的通胀率。守护 r171 / r172 / r175 |
| **EOL 记错写坏 JSON** | 以为 `src/data/formulas.json` 是 LF，按 LF 拼接追加 → `JSON.parse` 报 `Expected double-quoted property name in JSON at position ...`；实际 `formulas.json` / `model-chains.json` 是 **CRLF**，而 `help.json` / README / SKILL / setup-kernel / awareness.ts 是 LF | 追加前先 `t.includes("\r\n") ? "\r\n" : "\n"` 自适应；尾锚点按文件自身（formulas 用 ` }`+CRLF+`]`、chains 用 CRLF+` ]`+CRLF+`}`）；写坏先 `git checkout -- <文件>` 再按同一 EOL 重做。守护 r176 |
| **多套比例口径混用** | support_ratio（劳动/非劳动）是 dependency_ratio（非劳动/劳动）的倒数；combined_ratio = loss_ratio + expense_ratio 是承保口径、不是赔付率；把「劳动人口占比」当「劳动参与率」会高估 | 写公式前先定分母与口径，unit 明写「0.6 表示 60%」；同族互点名（support_ratio desc 点名倒数是 dependency_ratio）。守护 r178 |
| **以为性能热点还在、其实已向量化** | P1 调研报告列的 kriging 变差函数 / bootstrap / cox 风险集三重 for 循环，改前实测都已向量化（`pdist`+`triu_indices`、`rng.integers(size=(draws,n))`、`cumsum` 前缀和）——照报告直接改会白改甚至改坏 | 改性能前先读函数体确认循环还在，旧调研结论会随版本过时；本轮真正缺的是输入规模闸与大矩阵 BigNumber 求逆，守护 `test-v3/r179-perf-guards.mjs` |
| **技能文件逼近 15000 字符** | SKILL.md 曾到 14991/15000（余 9 字符），再想加一个 operation 说明都写不进；而且「能力速查」独占 61%，其中 topology/manage 的低频细节占该节 59% | 结构失衡不是数据错：把低频细节整段搬到 `skills/world-deduction/reference/*.md`，SKILL 只留入口；reference 内容同样被 skill-sync 扫描（别在 reference 里塞带反引号的假 operation 名）。守护 `test-v3/r180-skill-structure.mjs`（SKILL<15000 + 引用悬空 + 四数动态一致）；生成索引用 `npm run gen:skill-ref` |
| **索引与校验数字不同步** | `gen:skill-ref` 一直手动跑，改了 operation / 公式 / help 忘重生成 → `reference/*.md` 静默过期；r180 只校验 operation/help/公式/推演链四数，内核能力数（74）改了抓不到 | 把 gen 挂进 `pre-commit`：build（lib 被忽略、安全）→ gen → `git diff --quiet -- skills/world-deduction/reference`，有 diff 就 fail-closed 提示手动 add；r180 用括号匹配数 `CAPABILITIES` 顶层键（4 空格缩进 + 冒号 + 左大括号）补齐能力数校验。守护 `test-v3/r180-skill-structure.mjs` / `.git-hooks/pre-commit` |
| **贸易类公式的分母决定方向** | 机会成本写成 aY/aX 而不是 aX/aY，比较优势方向完全颠倒；贸易条件把进口/出口写反而「改善」变「恶化」——两者都 `ok=true` 无提示 | 先定分母再写 expr：机会成本 = 生产 1 单位 X 要放弃的 Y 数量（aX/aY，越小越有优势）、贸易条件 = 出口/进口（>1 改善）；desc 写清方向并用成对断言锁（r181 比较优势方向、DWL 倒置为负）。守护 `test-v3/r181-trade-transport.mjs` |
| **pipeline 步的参数必须放 args 对象里** | workflow 里写 `{as:"s1", op:"evaluate", expression:"..."}`（参数平铺在顶层）→ dispatch 取 `record["args"]` 为空，报「表达式为空」，整条编排第一步就失败 | 每步形如 `{as:"s1", op:"evaluate", args:{expression:"..."}}`、`{as:"s2", op:"formula", args:{formula:"...", params:{...}}}`；参数一律进 `args`，只有 `as`/`op`/`needs` 在顶层。守护 test-v3/r182-management-supply.mjs |
| **rotating-file-stream 的 size 单位须大写** | 写 `size: 2*1024*1024`（number）或 `size: '2mb'` → TS2769 无匹配重载，编译失败；`size` 只收字符串且单位大写 | 查 `node_modules/rotating-file-stream/dist/types/index.d.ts`：`FileSizeUnit = "B"|"K"|"M"|"G"`，写 `size: '2M'` |
| **测试统计行须用中文格式** | 测试末尾写 `pass=32 fail=0`，而 `scripts/test-report.mjs` 的 `parseCounts` 正则 `/通过\s*(\d+)\s*[，,]\s*失败\s*(\d+)/` 解析不到 → 报告记「未解析到统计行」，该套被记为 failed=1（实际全绿） | 统计行写 `通过 X，失败 Y`，与框架解析对齐；新增测试先对齐这个格式 |

## 五、文档索引

| 文档 | 内容 |
|---|---|
| **[开发踩坑预防表](docs/开发踩坑预防表.md)** | **动手前先扫**：74 条踩过的坑（现象/根因/正确做法/出处），按单位/精度/输出契约/测试/算法/工具链分类 |
| **[全量测试报告](test-v3/test-report.json)** | **机器可读**：111 套逐套项数、总数、失败清单、最近运行时间（`npm run test:report` 生成） |
| **[项目状态总结](docs/项目状态总结_2026-11-12.md)** | **接手先读**：已实现/未实现全清单 |
| **[全量功能清单](docs/全量功能清单.md)** | **逐条查**：39 operation + 29 子命令 + 反馈包 18 项，每行标状态 |
| **[反馈包功能建议清单](docs/反馈包功能建议清单.md)** | 反馈包希望添加的 **38 项**功能，逐条给原始要求与状态 |
| **[56 领域覆盖落账](docs/56领域覆盖落账.md)** | **能算到哪一步**：56 个一级领域逐条给档位（完整 17 / 基本 27 / 薄弱 9 / 未覆盖 3）、项级实现度、内核能力、已验锚点、缺口 |
| **[覆盖水分审计](docs/覆盖水分审计.md)** | **水分有多少**：把附录 B 的关键能力拆成 201 项逐项判（实现 121.5 项 = 60.4%），四类结构性问题与 5 个零项领域 |
| **[优化备忘录](docs/优化备忘录.md)** | **省体积的账**：逐条记「做法/实测收益/代价/状态」，如 formula-web.json 预压缩省 4.07 MB 解包体积但发布包不变 |
| **[子能力穷举清单](docs/子能力穷举清单.md)** | **排期看这个**：56 个领域拆到 412 个二级子能力（✓399/◐2/✗11），逐项标状态与批次，排成 20 批工作流（W1–W20 全部完成；剩 11 项需外部系统），每批带可复现锚点 |
| **[功能分类清单](docs/功能分类清单.md)** | **先看这个**：五类功能（数值/公式库/推演/依赖图谱/实体拓扑）各自的 operation、代码、缺口 |
| [功能与代码清单](docs/功能与代码清单.md) | 按文件目录的另一种视角（14 域 / 125 文件） |
| **[重构清单与工作计划](docs/重构清单与工作计划.md)** | **当前优先任务**：手搓换开源，四阶段 5 天 |
| [开工前先查开源](docs/开工前先查开源.md) | **开工前必读**的流程规则 |
| [工程质量评估报告](docs/工程质量评估报告_2026-11-11.md) | 缺陷与能力缺口的完整评估 |
| [功能详解](docs/功能详解.md) | 每个 operation 怎么用、怎么读结果 |
| [复合单位体系规划](docs/复合单位体系规划.md) | 复合单位的现状与选型（未开工） |
| [带拓扑的编制树规划](docs/带拓扑的编制树规划.md) | 编制树泛化 + 功能拓扑化的判断 |
| [空间拓扑层规划](docs/空间拓扑层规划.md) | 地形/建筑/载具的几何与连通（未开工） |
| [skills/world-deduction](skills/world-deduction/SKILL.md) | 给 AI 的技能文档（需随功能同步） |
| **[公式参数口径规则](docs/公式参数口径规则.md)** | **写公式前看**：什么单位能进参数、`dimension` 管什么、百分数与货币怎么标、pipeline 口径警告 |

## 六、skill 必须同步

`skills/world-deduction/SKILL.md` 是 AI 认识这个插件的入口。

**新增 operation 必须同步 skill**，否则 AI 永远不知道有这功能。
`test-v3/skill-sync.mjs` 会检查：所有 operation 都被提到、
引用的 `helpTopic` 真实存在、写死的数字与当前一致。

## 七、发版

用户规则（2026-11-09）：**默认只同步 git**（commit + push），
npm 发版改为「攒多了再更新」。发版时需完整验证链路
（registry 查询 → 装临时目录 → 真实调用 → shasum 字节比对）。
