# manage / 工作区 · 数据 · 地图 · 优化（从 SKILL.md 外移）

> 这是低频参数速查；用法以 operation 的 help 与现场查询为准。

## manage 速查

| 想做什么 | op | 关键参数 |
|---|---|---|
| 能力目录 / 某节全文 / 按任务搜 | `help` | 不带参=目录；`helpTopic:"矩阵"`；`helpQuery:"..."` |
| 工作区变量 / 切换世界 / 导出 | `workspace` | `action2:"set"（或 "list" / "export" / "import"）` |
| 自设单位增删查 | `unit_custom` | `action2:"add/list/remove/check"`+`unit:{display,dimension,factor}`；同名可覆盖，撞标准单位硬拒 |
| **自动入库** | 任意 op | 加 `saveAs:"记录名"` → 成功结果自动写进统一数据层（失败不入库） |
| **数据检索（全文）** | `data` | `dataAction:"search", query:"关键词"`（minisearch + 中文分词）；`dataAction:"migrate"` 把旧 workspace/归档导入统一库（幂等） |
| **全球地图（地形/地质/国家）** | `world-map` | ★`worldTopology:"sphere"`（球体，经度环绕——**跨 180° 经线不绕远路**）或 `"plane"`（天圆地方）；`mapDistance:{from,to}` 查两点实际距离（球体用大圆） | `{mapWidth,mapHeight,seed,seaLevel(陆地目标占比),mountainScale,riverCount,nationCount,mineralDensity,edits,ascii}` → 高度场/地形分类/河流/矿产/国家边界（Voronoi）+ **精细 ASCII 地图（ascii，默认 120×60，含高度带/河矿/国界与图例）**；`edits:[{x,y,height,seaLevel,nation,mineral}]` 改地形/国界/矿产（1–3，0 清除）。★ **随机大陆只作相对位置与距离校验，不作真实底图**；**多尺度**：首都/经济中心/国界段各附局部放大图（value.focusMaps）；**真实地球历史节点** earthNode:"medieval/pre-ww1/pre-ww2/cold-war"（默认文本地图；layers 多层成图，海拔 10 带）；**预存真实地球** earthEra:"1500/…/2000"（简化轮廓）；**地图模型** mapModel:save/load/list + modelName；**导出** export:"txt/md/json/**svg（推荐）**"；SVG 支持 viewBox 放大 |
| **简化环流** | `world-map` + `climate:true` | 热成风 `u∝−(1/f)·∂T/∂y` + 三圈环流（Hadley/Ferrel/Polar）+ 水汽平流；地球校核：三带风向与量级一致。**定常解，不是 CFD** |
| **极宏观三机制** | `world-map` + `climate:true` | 季风（降水 ±14%）、洋流（沿岸 ±1.5 K）、云（温度 ∓1–2 K）；粗到只剩常数，不是环流模型 |
| **通用气候拟合** | `world-map` + `climate:true` | 地球标定的解析模型：`T(φ)=T_eq−ΔT·(1−cos^p φ)`（p 由地球 7 点最小二乘定标）；换行星参数（光照/温室/气压/自转/倾角/陆地率）自动缩放 |
| **气候层** | `world-map` + `climate:true` | 温度（纬度+海拔递减）、降水（ITCZ/副高/极锋 + 距海 + 迎风坡−雨影）、分区（K 类）、可耕率；`world-build` 加 `useMap:true` 用气候可耕率反算承载力（10% → 46–53%，承载力 14.8 亿 → 68–78 亿） |
| **完整世界编排** | `world-build` | `{planetMass, planetRadius, orbitAU, starMass, initialPopulation, muPerPerson}` → 一次跑完：世界骨架→可耕土地→承载力→百年人口→粮食上限→疆域半径→舱室需求，并给出**瓶颈**（哪一步先撞上限） |
| **跨模块对账** | `crosscheck` | 5 项比对（逃逸/年长/排水量/耗氧/人口）；`checkId` 只跑某项 |
| **系统动力学（存量/流量）** | `simulate` | `{stocks:{name:{initial}}, flows:{name:{to,rate}}（rate 可用存量名与 t）, dt, simSteps}` → 各存量时间序列/峰值/拐点判定（长期动态：人口-资源-污染） |
| **线性/整数规划（最优配比）** | `optimize` | `{objective, opType:"max"（或 "min"）, constraints:{资源:{max,min}}, lpVariables:{x:{资源:消耗, 目标:贡献}}, integers:[...]}` → 最优值/变量取值/无解或无界 |
| **统一数据层（记录/血缘）** | `data` | `dataAction:"put"（或 "get"/"query"/"lineage"/"export"/"import"）`；`dataVersion:N` 取历史版本；`compactThreshold` 压缩日志；记录 `{kind,name,tags,refs,payload}`，同名再写即新版本；血缘查「依赖谁/被谁用」 |
| 自定义量（带量纲新常数） | `custom` | 名称+单位+量纲 |
| 天体数据 / 依赖传导 | `bodies` / `dependency` | 行星恒星半径质量温度；`node` 查上下游 |
| 量纲声明体检 | `quantities` | 给定量的量纲声明 |
| 解析 PDF | `document` | `action:"extract"（或 "tables" / "numbers"）` + `path`（不做 OCR） |

**两处易错**：`workspace` 存的变量默认不参与计算（要 `useWorkspaceVariables:true`）；`constants` 改全局表（`preview:true` 只算不存）。


