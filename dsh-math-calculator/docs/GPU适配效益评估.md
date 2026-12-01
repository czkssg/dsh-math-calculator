# GPU 适配效益评估

> 对象：dsh-math-calculator（TS 插件层 + Python 内核） · 侧重：是否值得做 GPU 化、优先级与成本收益
> 时点：2026-12-01 · 评估人：lead
> 口径：结构事实来自源码实测；加速比/盈亏平衡为公开硬件典型参数下的**量级估算**（非本机实跑基准）

## 0. 结论（TL;DR）

**不建议对该插件做 GPU 适配。整体投入产出为负，建议优先级 P3（不做）。** 仅在将来出现「批量 / 服务化」新需求时，再对白名单 4 类能力做「可选 GPU 后端 + 规模阈值 + 运行时探测 + 自动 CPU 降级」。

四条硬理由：

1. **负载形态不匹配**：这是 AI 按需单次调用的交互式计算器，单次请求规模很小（示例矩阵 2×2~120×120、SIR 3 状态、常驻内核单次 4–7 ms）。GPU 擅长的是「大批量、可并行、数据驻留显存」，两者错位。
2. **TS 层与符号层占能力面大头且不可 GPU 化**：mathjs BigNumber 64 位是软件模拟任意精度（GPU 只擅 float32/64）；872 条公式库是标量求值；内核 74 个能力中约 1/3 是 sympy 符号推理（串行、不规则）。这些 GPU 收益≈0。
3. **小任务的固定开销吃掉加速**：单次矩阵乘要 GPU 不亏，规模需 > ~485 阶（含 1.5 ms 传输、不含首次 CUDA context ~300 ms）；典型请求远低于此，首次 context + 传输反而把交互延迟拉高。
4. **成本高、违背现有哲学**：cupy/torch 是数百 MB~数 GB 的重依赖、绑定 CUDA 版本；插件当前是「无 Python 也能用（回退内置）、内核纯可选增强」。引入 GPU 让分发/测试矩阵爆炸，ROI 为负（每次省 0.5 s，也要 ~115 万次调用才回本约 4 万元开发）。

## 1. 事实基线（源码实测）

| 项 | 数值 |
|---|---|
| TS 依赖 | 21 个（mathjs / algebrite / ml-matrix / jstat / graphology / javascript-lp-solver / astronomy-engine / pdf-parse / pino / ucum…） |
| TS 源文件 | 202 个 .ts，15 个 feature 目录 |
| Python 内核 | `kernel/localmath_kernel.py`，15453 行 / 755 KB，74 个 `cap_*` 能力 |
| 内核 numpy/scipy 用量 | `np.` 出现 1074 次，`scipy` 142 次，显式 `for` 循环 642 个 |
| 现有 GPU 相关引用 | 0（cupy / cuda / torch / numexpr / numba 均无） |
| 运行形态 | 常驻 Python 子进程，JSON-RPC over stdio；冷启动 ~2.4 s、常驻单次 4–7 ms；无 Python 时回退内置并 notice |
| 本机硬件（本次实测） | RTX 3060 Laptop（~10 TFLOPS FP32、~336 GB/s 显存带宽、6–8 GB）+ AMD Ryzen 7 5800H（另有 AMD 核显 / MuMu 虚拟显示） |

## 2. 分层收益判定

### L0 — TS 层（mathjs / 公式库 / 分诊 / 单位 / 数据层）：收益 ≈ 0（不做）
- BigNumber 64 位任意精度：GPU 无原生对应；改 float32 会丢精度、违背「可信度标签 / 精确值」承诺。
- 872 条公式库、单位换算、分诊、路由：标量与字符串 / 控制流密集，无并行度。
- 结论：GPU 化只会更慢（传输 + context），并破坏精度契约。

### L1 — 符号内核（sympy 系，约 25 个 cap）：收益 ≈ 0（不做）
integrate / differentiate / simplify / solve / dsolve / series / limit / special / combinatorics / lie / diffgeom / complex / transform（符号）/ groebner / algebra / numberfield / grouprep / operator / category / homology（小）/ proofcheck / proof / prover / logic（小）/ fuzzy：
- 符号推理串行、分支不规则、中间表达式膨胀，没有可映射到 GPU 的数据并行结构；规模也基本是符号式微积分 / 代数，GPU 无收益。

### L2 — 数值内核（numpy/scipy 系，约 30 个 cap）：取决于输入规模，典型请求下为负
真正「可并行」的只有下面几类，且只在**大规模**输入下才划算：

| 能力 | 计算结构 | GPU 有意义的最小规模（估算） | 现状典型规模 |
|---|---|---|---|
| linalg（矩阵乘 / 分解 / 逆） | O(n³) | n > ~485（单次盈亏平衡） | 2×2~120×120 |
| fft | O(N log N) 长序列 | N > ~10⁶ | 几百~几千点 |
| mcmc / 蒙特卡洛 | 大量独立采样 | 样本 > ~10⁵~10⁶ | 千级 |
| kriging | 协方差 O(n³) 求逆 | n > ~500~2000 | 十~百点 |
| tensor / decomp | 大矩阵乘 / SVD | 张量维度 > ~10³ | 小规模 |
| ml（kmeans / pca / cv） | 大样本批量算子 | 样本×特征 > ~10⁶ | 极小示例 |

其余能力（stats / timeseries / optimize（LP 走 HiGHS，CPU）/ root_find / ode_num（小状态）/ kalman（串行）/ fem（稀疏直接法）/ fem2d / graph_alg（图遍历）/ queue / actuarial / survival / causal / econometrics / control / order / markov / sysid / geometry / plot / crypto / cox / qp / signalproc / wavelet / sobol / sensitivity / doe）：
- 要么串行依赖（kalman、ODE 时间步进、图遍历），要么小规模，要么是稀疏 / 组合优化（GPU 反而更差，稀疏直接法难并行、LP/MILP 是分支定界）。
- 结论：L2 中最多 4~6 个能力在「超大输入」时有 10~100× 收益，但当前使用模式不产生这种输入。

## 3. 量化：加速比与盈亏平衡

参数：CPU ~100–150 GFLOPS BLAS、GPU ~10 TFLOPS FP32、PCIe 有效带宽 ~25 GB/s；均为公开典型值，量级估算。

| 场景 | CPU | GPU（含传输） | 加速比 | 备注 |
|---|---|---|---|---|
| 4096×4096 matmul | ~0.69 s | ~6.9 ms + ~0.64 ms 传输 | ~90× | 唯一「真香」档，但仍受 context / 传输影响 |
| 120×120 matmul | ~17 µs | ~0.17 µs 纯算 + ~0.64 ms 传输 | **< 0.03×（更慢）** | 典型请求，GPU 倒亏 |
| 1e6 路径蒙特卡洛 | ~200 ms（numpy 向量化） | ~10 ms | ~20× | 需 N ≥ 1e6 才出现 |
| 单次矩阵乘盈亏平衡 | — | — | n ≈ 485 阶 | 不含首次 context ~300 ms |

**Amdahl（阿姆达尔）上限**：即使被加速部分占 20% 且加速 100×，整体也只有 `1/(0.8+0.2/100)=1.25×（+25%）`；若可并行部分只占 5%，上限仅 `1/(0.95+0.05/100)=1.05×（+5%）`。而插件整体耗时里大部分是解释启动、JSON 序列化、符号 / 控制流，可并行部分极小。

**成本回收**：设 GPU 化开发约 4 万元（20 人日 × 2000 元），每次调用平均只省 0.3–0.5 秒，需 **115 万–192 万次**调用才回本；即便只对大任务省 2 秒，也需 **28.8 万次**。对个人 / 小团队用的交互式插件，这个调用量级不现实。

## 4. 成本与风险

- **依赖体积**：cupy-cudaXX wheel 约 100–200 MB（还需匹配的 CUDA runtime，数百 MB）；torch cu 版 wheel 约 2–3 GB。对比当前「无 Python 也能用」的轻量定位，是数量级膨胀。
- **分发**：需按 CUDA 版本出多套 wheel；无 N 卡用户（本机另有 AMD 核显、MuMu 虚拟显示）完全用不上，且必须保证「不装也能跑」。
- **工程**：双后端（CPU/GPU）两套实现 + 两套测试、运行时探测（cupy 能否导入、显存够不够）、规模阈值路由、结果回传、精度（float32 风险 vs 现有 BigNumber/float64 承诺）、首次 context 预热与常驻显存。
- **风险**：GPU 不可用 / 显存不足时必须 CPU 降级（否则破坏「永远可用」）；GPU float32 与 64 位精度契约冲突；上下文切换延迟破坏交互体感。

## 5. 推荐路线

- **P0（现在该做）：不做 GPU 化。** 把预算投到真正影响使用的点。
- **P1（更高性价比的替代优化，建议做）**：
  1. 用 numba / numexpr 或向量化消掉内核里 642 个显式 `for` 循环的热点（纯 CPU，零分发风险）；
  2. 数值路径避免 BigNumber，改用 float64 实例（已有 `floatMath` 回退机制可复用）；
  3. 大输入能力加「规模上限 + 提示」，超限建议离线批处理，而不是硬算卡死。
- **P2 / P3（仅在出现「批量 / 服务化」新需求时再评估）**：若将来要把插件当服务批量跑（一次几千个矩阵、上百万次蒙特卡洛），再对**白名单 4 类**（linalg / fft / mcmc / kriging）加「可选 cupy 后端 + 规模阈值（如 matmul n > 1000、fft N > 1e6、mcmc 样本 > 1e5）+ 运行时探测 + 自动 CPU 降级」。届时再单独做实测基准（我可在有 GPU 的本机另写 micro-benchmark，实测 CPU vs cupy 真实耗时，不改 src）。

## 6. 一句话

> 硬件（RTX 3060）不是瓶颈，**负载形态才是**：这是「单次、小规模、交互式」的数学助手，GPU 的强项（大批量并行）在这里基本用不上；先把 642 个 Python 循环向量化、把数值路径从 BigNumber 换到 float64，性价比远高于上 GPU。

---

### 附：估算参数与口径
- CPU / GPU 峰值与带宽为公开硬件典型值（RTX 3060 Laptop ~10 TFLOPS FP32 / 336 GB/s；Ryzen 7 5800H BLAS ~100–150 GFLOPS；PCIe 有效 ~25 GB/s），**非本机实跑基准**；如需实测可另写 benchmark 脚本。
- 回本计算按人力 2000 元 / 人日、250 元 / 小时折算。
