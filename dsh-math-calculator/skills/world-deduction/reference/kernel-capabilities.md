# 内核能力：按需查询，不要背表

`math_execute` 的 `operation:"kernel"` 后面可以跟 74 个能力。每个能力的参数名、说明、
领域都住在内核里，**用一行查询取回你要的那几个**，别凭记忆猜参数名，也别一次读全表。

## 怎么查（这就是 help）

```json
{ "operation": "kernel", "capability": "capabilities", "query": "queue" }
```

- `result`：命中的能力名列表（如 `内核能力匹配「queue」（1/74）：queue`）。
- `value.capabilities`：每个能力一项，含 `domain` / `desc` / `params`——`params` 里的键名
  抄进下一次调用即可，是最新的事实源。
- 省略 `query` → 全部 74 个；命中 0 项时会提示换词。
- 英文按能力名 / 说明 / 领域子串匹配（`proof` 同时命中 `proof` 与 `proofcheck`）。
- 中文自动展开：`排队` → `queue`，`证明` → `prover`/`proof`/`proofcheck`，
  `滤波` → `kalman`，`微积分` → 积分/求导/极限/级数，`实验设计` → `doe`，`生存` → `survival`/`cox`。

## 两步走

```json
{ "operation": "kernel", "capability": "capabilities", "query": "survival" }
{ "operation": "kernel", "capability": "survival", "op": "km", "times": [1,2,3], "events": [1,1,0] }
```

同一能力下常有多个 `op`（子功能），`desc` 里会列出来；查一次就知道有哪些 op、各要什么参数。

## 健康检查与降级

`{ "operation": "kernel", "capability": "health" }` → Python 版本与契约版本。
内核不可用时：`integrate` / `differentiate` / `simplify` / `solve` 自动回退内置实现并给 notice，
其余能力报 `unavailable`——**不会静默给错答案**。

## 能力名单（只知道「有什么」，参数一律现查）

**符号与代数**：integrate differentiate simplify solve dsolve series limit linalg special combinatorics number_theory specfun groebner algebra numberfield grouprep operator decomp

**数值与统计**：stats timeseries fft ode_num numethods root_find optimize qp tensor nonparam fractal wavelet transform signalproc geometry kriging sensitivity doe sobol mcmc kalman queue control lqr optimal_control ml plot

**模型与结构**：markov sysid survival cox fem fem2d actuarial crypto finance game dynamics info econometrics proof proofcheck prover logic causal lie diffgeom complex category homology graph_alg fuzzy omp integral_eq order

## 常见坑

- 参数名与工具级参数共用键空间：`x` / `y` / `samples` / `q` / `r` / `p` / `at` / `query` 已被占用，
  内核侧用 `design` / `labels` / `samplePoints` 这类具体名——所以必须现查。
- 未知 `op` 报 `unknown_subcommand` 并列出可用 op，不会静默走默认分支。
- 中文关键词查不到时先不带 `query` 看全量名单，确认能力叫什么。