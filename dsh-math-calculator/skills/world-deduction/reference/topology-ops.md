# topology / 空间 · 编制 · 工程（从 SKILL.md 外移）

> 这是低频参数速查；用法以 operation 的 help 与现场查询为准。

## topology 速查

| 想做什么 | op | 关键参数 |
|---|---|---|
| 通用图 / 路径 / 视线 / 可达 | `topology` | `action:"model"（或 "route" / "sightline" / "reachable"）` |
| 编制拓扑（军队/政府） | `topology` | `action:"org"` + `units:[{id,level,headcount,parent}]` |
| 地形 / 舱室 / 建筑 | `topology` | `action:"terrain"（或 "ship"）` + 节点/舱室/通道 |
| 结构容量与**工程校核** | `topology` | `action:"structure"（或 "ship"）` + `kind`：`building`（或 `vehicle` / `space-vessel` / `space-habitat` / `enclosure` / `greenhouse` / `closed-loop` / `megastructure` / `sponge` / `mechanism` / `fluid-power` / `gear-train`）（规则表驱动） |
| **液压/气动** | `topology` | `kind:"fluid-power"` + `{pressurePa,flowM3s,efficiency,boreMm,rodMm}` → 液压功率/输出功率/推力/回程力/缸速 |
| **热工** | `topology` | `kind:"thermal"` + `{hotK,coldK,areaM2,uValueWm2K,inputW,outputW}` → 卡诺上限/实际效率/距上限百分比/换热功率 |
| **电气** | `topology` | `kind:"electric"` + `{voltageV, currentA 或 powerW, lengthM, crossSectionMm2}` → 线阻/压降%/线损/电流密度 |
| **流体** | `topology` | `kind:"fluid"` + `{diameterM,flowM3s,lengthM,densityKgM3,viscosityPaS,roughnessM}` → 流速/雷诺数/流态/沿程损失/水头 |
| **多级传动链** | `topology` | `kind:"gear-train"` + `{powerW,rpm,stages:[{ratio,efficiency}]}` → 总传动比/总效率/末级转速与扭矩/逐级累计 |
| 实体类型 / 自创 / 校验 | `topology` | `action:"entities"（或 "define" / "validate"）` |
| 拓扑模型存取 | `topology` | `action:"save"（或 "load" / "list" / "export" / "import"）` |
| 后勤/信息时延（疆域上限） | `topology` | `action:"logistics"` + `{mode,distanceKm,maxRoundTripDays}` |
| **面状绕障（绕山/绕湖/禁飞区）** | `topology` | `action:"avoid"` + `fromPoint/toPoint:{lat,lon}` + `obstacles:[[[lon,lat],…]]`；`gridKm`/`safetyKm`/`planetRadiusKm` |
| **公式网（常数→公式→公式）** | `formulas` | `query:"web"`（统计）；`formulaFocus` 传常数名/公式 id，`webDepth`/`webDirection`/`webLimit` |
| **公式调用带上下游** | `formula` | 默认返回 `value.web`（上游/下游）+ notice；`webContext:false` 关闭 |
| **架空常数可改** | formulas | 物理常数是参数（c、G、h_planck、NA、Lsun、rayleigh_factor…），默认现实值，params 里直接覆盖 |
| **常数联动** | constants | 改基础旋钮会自动重算派生量（hbar/R/mu0/sigma/alpha_fs/g/Lsun…）；不带参调用看「→ 派生」；调和办法见 docs/常数关系网.md |
| **随机数/行为映射** | random | randomSeed + count/min/max/integer；或 randomActors + randomTraits（子流，顺序无关） |
| **货币符号库** | currency | list/get（中文名/符号/缩写；不做汇率与购买力） |
| **入口路由** | （自动） | 用 evaluate 算别的需求时，结果里会提示该换哪个 operation（solve/topology/balance…） |
| **分诊与编排** | `route` / `verify` / `pipeline` | 域与类型分诊（传整句话时还给出任务路线：直答/对账/推演/查证）、双解互验、DAG 编排；`workflow:[{as,op,args}]` 里用 `{{步骤.字段}}` 取上一步输出（如 `{{w.value.planet.surfaceGravity}}`） |
| **先分诊** | （自动） | 直答/对账/推演/查证四条路；直答跳过全部 11 步，推演才走完整流程 |


