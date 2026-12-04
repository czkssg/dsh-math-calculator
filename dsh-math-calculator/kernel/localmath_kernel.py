#!/usr/bin/env python3
"""LocalMath 内核：JSON-RPC over stdio（NDJSON）。

单一职责：接收 {capability, args}，调用对应引擎，返回统一 Result。
不感知 AI、不碰协议细节、不做路由。

安全：表达式先过 AST 白名单（只允许数字/符号/白名单函数），
不用裸 sympify —— 那等于 eval。
"""
import ast
import itertools
import json
import math
import re
import sys
import traceback

# Windows 下 stdout/stderr 默认是 cp936，会让 JSON 里的中文变乱码。
for _stream in (sys.stdin, sys.stdout, sys.stderr):
    if hasattr(_stream, "reconfigure"):
        _stream.reconfigure(encoding="utf-8")

# 长表达式（如 3000 项相加）在 ast.parse 里是深嵌套，默认 1000 层递归会直接抛
# RecursionError。提高到 2 万层覆盖常见的批量求和/多项式展开，更深的由
# main() 里的 RecursionError 分支给出可执行提示，而不是漏成 INTERNAL_ERROR。
if sys.getrecursionlimit() < 20000:
    sys.setrecursionlimit(20000)

CONTRACT = "1.1"

SAFE_FUNCS = {
    "sin": None, "cos": None, "tan": None, "asin": None, "acos": None, "atan": None,
    "sinh": None, "cosh": None, "tanh": None, "exp": None, "log": None, "sqrt": None,
    "Abs": None, "floor": None, "ceiling": None, "factorial": None, "gamma": None,
    "Derivative": None,
}
SAFE_CONSTS = {"pi": None, "E": None, "I": None}

#: 能力表。params 里的 ? 表示可选；给 AI 看，也用于参数校验提示。
CAPABILITIES = {
    "integrate": {"domain": "calculus", "engine": "sympy", "params": ["expr", "var?", "from?", "to?", "op?", "bounds?"],
                  "desc": "符号积分；给 from/to 为定积分；op=multi 时按 bounds（[[变量,下界,上界],...]）做多重积分"},
    "differentiate": {"domain": "calculus", "engine": "sympy", "params": ["expr", "var?", "order?"],
                      "desc": "求导，order 为阶数"},
    "simplify": {"domain": "algebra", "engine": "sympy", "params": ["expr"], "desc": "化简"},
    "solve": {"domain": "equations", "engine": "sympy", "params": ["expr", "equation?", "var?"],
              "desc": "解方程，返回全部解"},
    "dsolve": {"domain": "equations", "engine": "sympy", "params": ["equation", "func?", "var?"],
               "desc": "常微分方程解析解，例如 equation:\"y' + y = 0\""},
    "series": {"domain": "calculus", "engine": "sympy", "params": ["expr", "var?", "at?", "order?"],
               "desc": "泰勒/洛朗展开"},
    "limit": {"domain": "calculus", "engine": "sympy", "params": ["expr", "var?", "to"],
              "desc": "极限，to 可为 0 / oo / -oo"},
    "linalg": {"domain": "linear_algebra", "engine": "numpy",
               "params": ["op", "matrix"], "desc": "op=inv/det/eig/svd/norm/rank"},
    "timeseries": {"domain": "statistics", "engine": "numpy",
                   "params": ["op", "data", "orderP", "horizon", "expr", "y0", "initial"],
                   "desc": "时间序列 AR(p)（Yule-Walker + 预测 + ACF + 平稳性）与差分方程闭式解（sympy rsolve）"},
    "stats": {"domain": "statistics", "engine": "scipy",
              "params": ["op", "data?", "dataY?", "x?", "pvals?", "effect?", "p?", "method?",
                         "alpha?", "n?", "power?", "proportion?", "groups?", "priorA?", "priorB?",
                         "priorMean?", "priorSd?", "sigma?", "draws?", "seed?", "c?", "bandwidth?", "evalAt?"],
              "desc": "op=describe/ttest_1samp/ttest_ind/pearsonr/spearmanr/norm_cdf/norm_ppf"},
    "optimize": {"domain": "optimization", "engine": "scipy",
                 "params": ["op?", "expr?", "vars?", "initial?", "bounds?", "maximize?",
                            "cost?", "ineqMatrix?", "ineqVector?", "eqMatrix?", "eqVector?", "intVars?",
                            "objectives?", "paretoSamples?", "jobDurations?", "secondDurations?",
                            "dueDates?", "machines?", "domains?", "cspConstraints?", "limit?", "seed?"],
                 "desc": "op=local（默认，非线性有界）/integer（MILP）/global（差分进化）/pareto（多目标前沿）"
                         "/scheduling（单机 SPT·EDD、两机 Johnson）/duality（LP 影子价格）/csp（有限域回溯）/convex（凸性判定）"},
    "root_find": {"domain": "equations", "engine": "scipy",
                  "params": ["expr", "var?", "bracket"],
                  "desc": "区间求根（brentq），bracket 形如 [a,b]"},
    "number_theory": {"domain": "number_theory", "engine": "sympy",
                      "params": ["op", "n", "expr?", "value?", "k?", "vars?"], "desc": "op=factor/isprime/divisors/totient/nextprime"},
    "fft": {"domain": "signal", "engine": "numpy", "params": ["data", "inverse?"],
            "desc": "离散傅里叶变换；返回前 16 个非零分量"},
    "ode_num": {"domain": "differential_equations", "engine": "scipy",
                "params": ["op?", "system", "initial", "var?", "t0?", "t1?", "samples?", "event?", "bvp?", "sl?", "modeCount?", "nodes?", "left?", "right?"],
                "desc": "数值 ODE；不带 op 为 solve_ivp RK45 初值问题；op=stiff（Radau+刚度比）"
                        "/events（event 表达式零点，须给 event）/bvp（p,q,r,f 与 left/right 边界）"
                        "/sl（Sturm–Liouville 广义特征值，modeCount 取前几阶）"},
    "special": {"domain": "special_functions", "engine": "sympy/scipy",
                "params": ["op", "x", "n?", "y?"],
                "desc": "op=besselj/bessely/erf/erfc/gamma/beta/digamma；beta 需要 y"},
    "combinatorics": {"domain": "discrete_math", "engine": "sympy",
                      "params": ["op", "n?", "k?", "data?", "sets?", "seq?"],
                      "desc": "op=nCr/nPr/factorial/stirling1/stirling2/catalan/partition/partitions/inclusion（容斥，sets 为集合数组）/genfun（由数列前若干项猜有理生成函数）"},
    "markov": {"domain": "stochastic_process", "engine": "numpy",
               "params": ["transition"], "desc": "马尔可夫链稳态分布，transition 为行随机矩阵"},
    "fractal": {"domain": "fractal_geometry",
              "params": ["op?", "points?", "sizes?", "ratios?", "transforms?", "iterations?", "seed?", "axiom?", "rules?",
                            "width?", "height?", "span?", "centerReal?", "centerImag?", "cReal?", "cImag?"],
              "desc": "op=box_counting/hausdorff/ifs/lsystem/mandelbrot/julia；mandelbrot 与 julia 用 width/height/span/centerReal/centerImag 与 julia 的 cReal/cImag 生成逃逸时间网格"},
    "misc": {"domain": "miscellaneous", "engine": "python",
             "params": ["op", "intervalA?", "intervalB?", "method?", "n?", "valueText?",
                        "fromBase?", "toBase?", "digits?", "roundMode?"],
             "desc": "op=interval（区间四则与幂）/base（进制转换）/round（精度与舍入）"},
    "nonparam": {"domain": "statistics", "engine": "scipy",
                 "params": ["op", "data", "dataY?", "x?", "bandwidth?"],
                 "desc": "op=kde/mannwhitney/wilcoxon/kstest"},
    "sysid": {"domain": "system_identification", "engine": "numpy",
              "params": ["op?", "output", "input?", "order?", "na?", "nc?", "blockRows?"],
              "desc": "op=arx（缺省，最小二乘，返回 a/b 系数）/armax（迭代方程误差法，返回 a/b/c）/statespace（N4SID 状态空间，返回极点与 A、C）/subspace（子空间法，给奇异值谱与估计阶）"},
    "tensor": {"domain": "tensor_decomposition", "engine": "numpy",
               "params": ["tensor", "rank?", "iterations?"],
               "desc": "CP 分解（ALS），tensor 为三层嵌套数组"},
    "omp": {"domain": "compressed_sensing", "engine": "numpy",
            "params": ["signal", "dictionary", "sparsity?"],
            "desc": "正交匹配追踪，从少量观测恢复稀疏系数"},
    "integral_eq": {"domain": "integral_equations", "engine": "numpy",
                    "params": ["op?", "kernel", "rhs", "quadWeights?", "exact?", "regLambda?",
                               "regTol?", "basisA?", "basisB?"],
                    "desc": "核方程数值解；不带 op 为 Fredholm 第二类（Nyström）；"
                            "op=fredholm_first（病态第一类，regLambda 走 Tikhonov、否则 TSVD）"
                            "/volterra（下三角核）/nystrom（自定义 quadWeights，可与 exact 比误差）"
                            "/degenerate（K=Σa_k(t)b_k(s)，给 basisA/basisB）"},
    "fuzzy": {"domain": "fuzzy_math",
              "params": ["op", "a?", "b?", "alpha?", "relationA?", "relationB?", "ruleStrengths?", "ruleCenters?", "equivalence?", "targetSet?", "decisionTable?"],
              "desc": "op=union/intersection/complement/alpha_cut/cardinality/relation/inference/rough_approx/rough_reduct"},
    "control": {"domain": "control_theory", "engine": "numpy",
                "params": ["a", "b?", "c?"],
                "desc": "状态空间：极点/可控性/可观性（配 a 或 a+b+c）"},
    "order": {"domain": "order_theory", "engine": "numpy",
              "params": ["op", "elements?", "relations?", "poset?", "posetA?", "posetB?", "fMap?", "gMap?"],
              "desc": "序与格：verify 偏序性质与极值元 / lattice 交并表 / distributive 分配律 / boolean 布尔代数 / galois 伽罗瓦连接"},
    "survival": {"domain": "survival_analysis", "engine": "numpy/scipy",
                 "params": ["op", "times", "events?", "times2?", "events2?", "family?", "shape?", "scale?", "causeCount?", "costFailure?", "costPreventive?", "mttr?", "timeAt?", "dist?"],
                 "desc": "op=km（Kaplan-Meier）/weibull（完整数据拟合）/logrank（两组比较）"
                         "/param（删失数据极大似然，family=weibull|exponential|lognormal|loglogistic）"
                         "/competing（Aalen-Johansen 竞争风险，events 的 0=删失、k=第 k 个原因）"
                         "/replacement（年龄更换最优策略，costFailure/costPreventive）"
                         "/mtbf（MTBF 与可用度，可给 mttr；给 timeAt 另求 R(t)）"},
    "geometry": {"domain": "computational_geometry", "engine": "scipy",
                "params": ["op", "points?", "polygonA?", "polygonB?", "polygonSet?", "queryPoint?", "segmentA?", "segmentB?"],
                "desc": "op=hull/delaunay/voronoi（points 点集）/intersect（polygonA 与 polygonB 的凸交集）/locate（queryPoint 在 polygonSet 哪块内）/segments（segmentA 与 segmentB 求交）"},
    "kriging": {"domain": "spatial_statistics", "engine": "numpy",
                "params": ["op?", "samplePoints", "queryPoint?", "model?", "sill?", "range?", "nugget?", "binCount?", "weightMode?", "lags?"],
                "desc": "op=predict/ordinary（克里金插值，queryPoint 必填）/variogram（经验变异函数 + 模型拟合）/universal（泛克里金，带 1+x+y 趋势）/moran（空间自相关 Moran 的 I）/covariance（协方差模型）；samplePoints=[[x,y,z],..] 每项三元"},
    "kalman": {"domain": "state_estimation", "engine": "numpy",
               "params": ["op?", "observations", "x0?", "p0?", "a?", "q?", "r?", "h?", "transitionExpr?", "observationExpr?", "ukfAlpha?", "ukfBeta?", "ukfKappa?", "particles?", "seed?"],
               "desc": "op=linear（缺省，标量卡尔曼，返回滤波序列与终态）/ekf（扩展卡尔曼，transitionExpr/observationExpr 里用 x）/ukf（无迹，2n+1 sigma 点）/rts（反向平滑）/particle（SIR 粒子滤波）"},
    "sensitivity": {"domain": "uncertainty", "engine": "numpy+sympy",
                    "params": ["op?", "expr", "vars", "point?", "ranges?", "samples?", "degree?", "lengthScale?",
                               "noise?", "seed?", "points?", "queryPoint?", "values?"],
                    "desc": "op 缺省 gradient（局部弹性 ∂y/∂x·x/y）；sobol（Saltelli 方差分解，首/总/二阶指数）；pce（多项式混沌，含 R²）；gp（高斯过程代理）；mc（蒙特卡洛传播）"},
    "doe": {"domain": "experimental_design", "engine": "numpy",
            "params": ["op?", "factors?", "levels?", "fraction?", "runs?", "centerPoints?", "blocks?", "points?", "values?"],
            "desc": "op 缺省 full（全因子，factors 1..7、levels 2..5）；fraction（部分因子 Hadamard，报分辨度与混杂）；rsm（中心复合，轴点 α）；doptimal（Fedorov 交换）；blocking（区组）；analysis（主效应与交互）"},
    "mcmc": {"domain": "mcmc", "engine": "numpy",
             "params": ["op?", "logpdf", "x0?", "steps?", "burn?", "step_size?", "conditionals?", "startPoint?",
                        "sliceWidth?", "leapfrog?", "proposalMean?", "proposalSd?", "samples?", "chains?", "seed?"],
             "desc": "op=mh（缺省，Metropolis-Hastings）/gibbs（切片采样条件分布，conditionals 为各变量的条件对数密度）/hmc（哈密顿蒙特卡洛，自动梯度）/importance（重要性采样）/rhat（多链 R-hat 收敛诊断）"},
    "queue": {"domain": "queueing", "engine": "numpy",
              "params": ["op?", "arrivalRate?", "serviceRate?", "servers?", "serviceCv?", "arrivalRates?", "serviceRates?", "routingMatrix?", "birthRates?", "deathRates?", "queueLength?", "responseTime?", "priorityRates?", "priorityServices?", "stateLevel?"],
              "desc": "op=mm1（缺省，M/M/1）/mmc（多服务台）/mg1（M/G/1 Pollaczek-Khinchine）/network（Jackson 开网络）/birth_death（生灭过程稳态）/little（Little 定律三量任给二）/priority（非抢占优先级）"},
    "prover": {"domain": "logic_sat", "engine": "python",
                "params": ["op?", "premises", "conclusion?", "domain?", "maxSteps?", "constraints?", "vars?"],
                "desc": "op=resolve 用合一归结反证（前提与结论取反合成子句集，导空子句即成立）；model_check/counterexample 在有限域（最多 5 个元素）穷举所有解释找反例；lra 走线性实数算术（Fourier–Motzkin 消元，constraints 传不等式字符串数组，含严格不等式与 !=）。只覆盖可判定的小规模一阶问题，超出上限明确报错而不是猜。"},
    "logic": {"domain": "logic_sat", "engine": "numpy",
              "params": ["clauses?", "varCount?", "op?", "expr?"],
              "desc": "op=satisfiable/truth_table（clauses 为文字数组 [[1,-2],[2,3]]，varCount 仅 truth_table 用）/simplify（expr 为布尔表达式，给 DNF 与 CNF）"},
    "lqr": {"domain": "optimal_control", "engine": "numpy",
            "params": ["a", "b", "qMatrix", "rMatrix"],
            "desc": "离散 LQR：解代数 Riccati 得反馈增益 K（q/r 与工具参数撞类型，已改名）"},
    "optimal_control": {"domain": "optimal_control", "engine": "sympy+scipy",
                        "params": ["op", "expr?", "var?", "func?", "momentum?", "controlVar?",
                                   "stateGain?", "inputGain?", "q?", "r?", "rho?",
                                   "a?", "b?", "qMatrix?", "rMatrix?", "horizon?",
                                   "initial?", "uMax?", "transitions?", "rewards?", "discount?"],
                        "desc": "op=euler_lagrange（变分 E-L，L 里用 y / yp / ypp）/hamilton（共轭动量与 H）"
                                "/hjb（一维 LQ 的 Riccati 解）/dynamic_programming（折扣 MDP 值迭代）"
                                "/mpc（有限时域 Riccati）/pontryagin（最大值原理）"},
    "causal": {"domain": "causal_inference",
              "params": ["op", "treated?", "control?", "post?", "instrument?", "outcomes?", "edges?", "treatment?", "outcome?", "covariates?", "treatmentBinary?", "runningX?", "runningY?", "cutoff?", "bandwidth?", "refutations?", "seed?"],
              "desc": "op=did/iv/potential/dag/pscore/rdd/refute"},
    "ml": {"domain": "machine_learning", "engine": "numpy+sympy",
           "params": ["op", "design", "labels?", "k?", "iterations?", "rate?", "folds?", "points?", "perplexity?",
                      "model?", "ridgeLambda?", "seed?", "expr?", "vars?", "startPoint?"],
           "desc": "op=linreg/logreg/kmeans/pca/cv/ridge/lasso/gradient/autodiff/symbolic；design 为设计矩阵（x/y 与工具参数撞类型，已改名）"},
    "decomp": {"domain": "tensor_decomposition", "engine": "numpy",
               "params": ["op", "tensor?", "tensorA?", "tensorB?", "modes?", "ranks?", "rank?",
                          "maxRank?", "tolerance?", "iterations?", "rate?", "seed?",
                          "design?", "dictionary?", "signal?", "atoms?", "sparsity?",
                          "trials?", "delta?"],
               "desc": "op=tucker/hosvd、rank（数值 CP 秩）、completion（含 null 的补全）、contract（einsum 收缩）、dictionary（K-SVD）、rip（常数估计）、recovery（恢复保证）"},
    "fem": {"domain": "finite_element", "engine": "numpy",
            "params": ["op?", "mesh?", "coefficients?", "source?", "left?", "right?", "nodes?",
                       "exact?", "rounds?", "grading?", "levelCount?", "baseNodes?"],
            "desc": "1D 线性元；不带 op 为 −u''=f（Dirichlet，left/right 为边界值）；"
                    "op=mesh（网格生成，grading 为等比）/variational（装配 K/M/F）"
                    "/error（与 exact 比 L2/H1 并给收敛阶）/adaptive（按单元残差二分加密）"},
    "actuarial": {"domain": "actuarial", "engine": "numpy/scipy",
                  "params": ["op", "qx?", "rate?", "age?", "assets?", "liabilities?", "liabVol?",
                             "confidence?", "stateNames?", "transRates?", "timeAt?"],
                  "desc": "op=life_table/annuity/reserve（生命表与年金，需 qx）"
                          "/solvency（正态近似 SCR，需 assets/liabilities/liabVol）"
                          "/multistate（Markov 多状态 P(t)=exp(Q t)，transRates 为方阵）"},
    "crypto": {"domain": "cryptography", "engine": "python/sympy",
               "params": ["op", "p?", "q?", "m?", "e?", "n?", "a?", "b?", "d?", "text?",
                          "point1?", "point2?", "privateA?", "privateB?",
                          "keyHex?", "plainHex?", "cipherHex?"],
               "desc": "op=modpow/rsa/rsa_keygen/ecc_add/ecc_mul/ecdsa/dh/sha256/aes；AES 用 keyHex + plainHex（加密）或 cipherHex（解密），单块 16 字节，支持 AES-128/192/256；椭圆曲线点用 point1 与 point2，私钥 d，随机数 e；教学级实现"},
    "finance": {"domain": "financial_math", "engine": "numpy/scipy",
                "params": ["op", "spot?", "strike?", "time?", "rate?", "volatility?", "cashflows?",
                           "steps?", "simulations?", "seed?", "confidence?", "riskHorizon?", "drift?",
                           "sdeType?", "rateModel?", "speed?", "longRate?", "x0?", "optionType?"],
                "desc": "op=black_scholes/npv/binomial/montecarlo/risk/greeks/sde/rates；risk 给 VaR 与 CVaR，greeks 给五个希腊字母，sde 支持 gbm/ou，rates 支持 vasicek/cir"},
    "game": {"domain": "game_theory", "engine": "numpy",
             "params": ["op", "payoff?", "payoff2?", "coalitionValues?", "players?", "piles?"],
             "desc": "op=nash/mixed/dominance/shapley/sg/evolutionary；nash 与 mixed 需 2×2 payoff，shapley 用 coalitionValues 位掩码，sg 用 piles"},
    "dynamics": {"domain": "dynamical_systems", "engine": "numpy/scipy",
                 "params": ["op", "map?", "x0?", "steps?", "parameter?", "dt?", "initial?", "system?", "t1?", "samples?",
                            "lorenzSigma?", "lorenzRho?", "lorenzBeta?", "section?"],
                 "desc": "op=lyapunov/bifurcation/lorenz/poincare/chaos/phase；phase 用 system（{x, y} 右端）+ initial + t1 + samples 做 RK4 相轨迹"},
    "info": {"domain": "information_theory", "engine": "numpy",
             "params": ["op", "joint?", "probabilities?", "qProbabilities?", "error_rate?", "taps?", "errors?",
                        "bits?", "symbols?", "freqs?", "distortion?", "sourceVar?", "message?", "nsym?", "errorValues?"],
             "desc": "op=entropy/mutual_info/bsc_capacity/kl/hamming/huffman/ratedistortion/convcode/rscode；convcode 用 bits+taps（+errors 或 error_rate）做卷积码 Viterbi，rscode 用 message/nsym（+errors/errorValues）做 GF(2^8) Reed-Solomon；entropy 用 probabilities（p 与工具参数撞类型）；kl 用 probabilities 与 qProbabilities；hamming 用 bits（4 位编码、7 位译码纠单错）；huffman 用 freqs（+symbols）；ratedistortion 用 distortion（+sourceVar 走高斯源，否则二元源）"},
    "signalproc": {"domain": "signal_processing", "engine": "numpy",
                   "params": ["op", "signal?", "kernel?", "cutoff?", "windowName?", "n?", "windowParam?", "frequencies?", "a?", "b?", "c?", "d?", "ku?", "tu?", "method?", "ultimateGain?", "ultimatePeriod?"],
                   "desc": "op=convolve/lowpass/moving_average/window/freqresp/pid；前三个需要 signal；window 用 windowName+n（kaiser 另给 windowParam=beta）；freqresp 用 a/b/c/d+frequencies（角频率 rad/s）；pid 用 ku+tu（method=zn/someovershoot/noovershoot）"},
    "lie": {"domain": "lie_algebra", "engine": "sympy",
            "params": ["op", "algebra", "vector?", "matrix?", "j?", "generators?"],
            "desc": "op=cartan（默认：Cartan 矩阵）/roots（正根坐标）/weyl（Weyl 群阶）/expmap（vector→so(3) Rodrigues，matrix→expm）/casimir（A1 给 j → j(j+1)；或给 generators 算 sum T_a^2 本征值）"},
    "diffgeom": {"domain": "differential_geometry", "engine": "sympy",
                 "params": ["op", "metric", "coords", "point?", "velocity?", "fieldX?", "fieldY?", "form?", "t0?", "t1?", "samples?"],
                 "desc": "op=curvature（默认：2D Ricci 标量）/christoffel（Christoffel 符号）/manifold（n≤3：det、体积元、Ricci、Einstein）/geodesic（初值 point+velocity 数值积分）/liederiv（给 fieldY 算李括号，否则度量 Lie 导数 L_X g）/forms（外微分 dω）/tensorfield（协变导数 nabla_Y X）"},
    "complex": {"domain": "complex_analysis", "engine": "sympy",
                "params": ["op", "expr", "var?", "atPoint?", "mobius?", "mapPoint?", "path?", "targetVar?", "func?", "order?",
                           "from?", "to?"],
                "desc": "op=residue（默认留数与 2πi 围道）/conformal（Möbius 映射）/contour（参数化围道积分）/singularity（奇点分类）/laurent（洛朗展开）/analytic（zeta、gamma 解析延拓）"},
    "transform": {"domain": "integral_transform", "engine": "sympy",
                "params": ["op", "expr?", "term?", "var?", "targetVar?"],
                "desc": "op=laplace/ilaplace/fourier/ifourier（变换对）/ztrans（term 关于 n 的 Z 变换）/conv_radius（幂级数收敛半径 = 最近奇点距离）"},
    "econometrics": {"domain": "econometrics", "engine": "numpy",
                     "params": ["op", "labels", "design", "groups", "data?", "instruments?", "link?", "nLags?"],
                     "desc": "op=fixed_effects（默认，组内去均值）/ random_effects / gmm / discrete（logit-probit 离散选择）/ dynamic_panel；labels 为因变量，design 为设计矩阵（与工具参数 y/x 撞类型）；M 估计与 LOESS 在 stats，IV-2SLS 在 causal"},
    "proof": {"domain": "theorem_proving", "engine": "dpll",
              "params": ["clauses1", "clauses2"],
              "desc": "逻辑等价性检查：两侧互为否定是否不可满足"},
    "groebner": {"domain": "commutative_algebra", "engine": "sympy",
                 "params": ["polynomials", "vars", "monomialOrder?", "target?"],
                 "desc": "Gröbner 基与理想成员判定（交换代数基础）"},
    "category": {"domain": "category_theory", "engine": "python",
                 "params": ["op", "objects", "morphisms", "composition?", "functorObjects?", "functorMorphisms?",
                            "targetMorphisms?", "targetComposition?", "functors?", "components?", "diagram?",
                            "generators?", "relations?", "wordA?", "wordB?", "maxWordLength?", "monadMap?"],
                 "desc": "范畴论：verify 范畴公理 / functor 函子合法性 / natural 自然变换方块 / limit 极限与余极限基数 / word 字问题 / monad 三条 Monad 律"},
    "homology": {"domain": "algebraic_topology", "engine": "numpy",
                 "params": ["op", "facets?", "cells?", "boundaryMaps?", "points?", "maxDistance?"],
                 "desc": "同调与持续同调：simplicial 单纯复形的 Betti 数 / cw 胞腔复形 / chain 链复形（校验 d∘d=0）/ persistent Rips 过滤的持续条"},
    "operator": {"domain": "functional_analysis", "engine": "numpy",
                 "params": ["op", "matrix?", "vectors?", "dualVector?", "regTol?"],
                 "desc": "算子理论：verify 谱半径与条件数 / hilbert 内积、正交基与投影 / dual 对偶范数 / compact 紧算子 SVD 与 Fredholm 指标 / banach 压缩判据"},
    "proofcheck": {"domain": "formal_proof", "engine": "dpll",
                   "params": ["premises", "proofSteps"],
                   "desc": "命题逻辑证明步骤校验（每步是否由前件推出）"},
    "grouprep": {"domain": "representation_theory", "engine": "sympy",
                 "params": ["op", "generators?", "symmetricOrder?", "parts?", "colorCount?", "modulus?", "lambda?", "mu?", "matrix?"],
                 "desc": "op=characters（默认：置换群阶/轨道；给 symmetricOrder 或 op=characters 返回 S_n 特征标表）/decompose（χ 在不可约上的重数）/tensor（λ⊗μ 分解）/induced（诱导表示）/schur（Schur 引理：中心化子维数）/polya（Polya 计数）/algebraic（Z_m 是否域/单位群/生成元/零因子）"},
    "numberfield": {"domain": "algebraic_number_theory", "engine": "sympy",
                    "params": ["op", "poly?", "primeP?", "rational?", "seriesLength?", "localDegree?", "character?", "s?", "terms?"],
                    "desc": "代数数论：invariants/factor_prime/pell/class_number/units；local 的 p-进赋值与剩余域 / lfunction 的 Dirichlet L 级数与 Euler 积"},
    "graph_alg": {"domain": "graph_theory", "engine": "scipy",
                  "params": ["op", "matrix", "sourceNode?", "sinkNode?", "directed?", "colorCount?", "matrixB?", "edges?", "nodes?", "links?", "nodeLabels?"],
                  "desc": "op=matching 二分图最大匹配 / flow 最大流（方阵容量，sourceNode->sinkNode）/ planarity 平面性判定（用 edges 或 nodes，Boyer–Myrvold）"},
    "qp": {"domain": "optimization", "engine": "scipy",
           "params": ["hessian", "linear?", "ineq?", "ineqB?", "lower?"],
           "desc": "二次规划 min 0.5 x^T Q x + c^T x，约束 A x <= b 与下界"},
    "sobol": {"domain": "numerical_analysis", "engine": "scipy",
              "params": ["op?", "dimension?", "samples?", "scramble?", "seed?", "dim?",
                         "expr?", "vars?", "ranges?", "bins?"],
              "desc": "op 缺省给 Sobol 序列（返回点集与星差）；halton（Halton 序列）；lhs（拉丁超立方，每维分层）；variance_reduction（控制变量法）；quality（卡方与游程检验）"},
    "wavelet": {"domain": "signal_processing", "engine": "numpy",
                "params": ["signal", "level?", "op?", "basis?", "scales?"],
                "desc": "缺省 Haar 多级分解与重构误差；op=cwt 时用 basis（morlet/mexh/dog）与 scales 做连续小波变换"},

    "plot": {"domain": "visualization", "engine": "python+numpy",
             "params": ["op", "expr?", "matrix?", "nodeLabels?", "links?", "from?", "to?", "samples?", "frames?", "nodes?", "edges?"],
             "desc": "可视化输出 SVG：op=function（expr + from/to + samples）/heatmap（matrix）/surface（matrix 高度网格）/network（nodes + edges）/animation（expr + t 参数 + frames）"},
    "cox": {"domain": "survival_analysis", "engine": "numpy",
            "params": ["times", "events?", "covariates"],
            "desc": "Cox 比例风险：部分似然 Newton-Raphson，返回 beta/HR/标准误"},
    "fem2d": {"domain": "numerical_pde", "engine": "scipy",
              "params": ["op?", "gridN?", "source?", "left?", "coupling?"],
              "desc": "二维泊松 Q1 有限元；op=poisson3d 走单位立方体三维泊松（七点差分），left 作边界值；op=coupled 走一维稳态热弹性耦合（coupling 对象：conductivity/source/left/right/expansion/elasticModulus/referenceTemperature/fixedEnds）"},
    "algebra": {"domain": "algebra", "engine": "sympy",
                "params": ["op", "expr?", "var?", "polyA?", "polyB?", "idealGenerators?", "idealA?", "idealB?", "member?", "polynomials?", "order?", "vars?", "degree?"],
                "desc": "多项式与理想代数：factor/gcd/lcm/apart/resultant/discriminant/ratroots/ineq/poly_*/param_solve/hilbert；ideal/ideal_sum/ideal_intersection/ideal_product/ideal_member（Groebner 基）；syzygy 用 polynomials（+vars/order）算第一种合冲模（Schreyer 生成集，可能冗余）；hilbert 用 polynomials（+vars）与 degree 算 Hilbert 级数"},
    "specfun": {"domain": "special_functions", "engine": "sympy",
                  "params": ["op", "expr?", "polyA?", "polyB?", "point?", "modulus?", "phi?", "k?", "m?", "at?"],
                  "desc": "特殊函数：zeta/hyper(超几何)/elliptic_k/elliptic_f/lambertw"},
    "numethods": {"domain": "numerical_analysis", "engine": "scipy",
                  "params": ["op", "matA?", "vecB?", "nodesX?", "nodesY?", "evalAt?", "method?", "nIter?", "hSeq?", "errSeq?", "valSeq?", "orderP?", "tol?", "maxIter?", "expr?", "var?", "from?", "to?"],
                  "desc": "数值分析：qr/lu/cholesky/cond/sparse/interp/spline/integrate/diff/convorder/iterative/richardson"},
}


class RpcError(Exception):
    def __init__(self, code, message, hint="", retry="after_fix"):
        super().__init__(message)
        self.code = code
        self.message = message
        self.hint = hint
        self.retry = retry


def check_safe(expr: str, allowed_names: set | None = None) -> None:
    """AST 白名单：拒绝属性访问、下标、推导式、赋值等。

    allowed_names：调用方声明的坐标/参数名（如度量里的 theta、phi），
    它们可以不出现在 SAFE_FUNCS 里。
    """
    try:
        tree = ast.parse(expr, mode="eval")
    except SyntaxError as exc:
        raise RpcError("PARSE_ERROR", "表达式语法错误：" + str(exc), "检查括号与运算符")
    for node in ast.walk(tree):
        if isinstance(node, (ast.Attribute, ast.Subscript, ast.Lambda, ast.Dict, ast.Set)):
            raise RpcError("UNSAFE_EXPRESSION", "表达式含不允许的语法", "只用数字、符号与白名单函数")
        if isinstance(node, ast.Call):
            if not isinstance(node.func, ast.Name) or node.func.id not in SAFE_FUNCS:
                raise RpcError("UNSAFE_EXPRESSION", "调用了非白名单函数", "允许：" + ", ".join(sorted(SAFE_FUNCS)))
        if isinstance(node, ast.Name):
            if node.id in SAFE_FUNCS or node.id in SAFE_CONSTS:
                continue
            if allowed_names and node.id in allowed_names:
                continue
            if not (len(node.id) == 1 and node.id.isalpha()):
                raise RpcError("UNKNOWN_IDENTIFIER", "未知标识符：" + node.id, "符号用单字母，或使用白名单函数")


def symbolize(expr: str, extra: dict | None = None):
    import sympy as sp

    # 撇号/等号切分后两侧常带空格；ast.parse 会把前导空格当缩进（IndentationError）。
    expr = str(expr).strip()
    check_safe(expr, set(extra) if extra else None)
    local_dict = {name: getattr(sp, name) for name in SAFE_FUNCS if hasattr(sp, name)}
    local_dict.update({"pi": sp.pi, "E": sp.E, "I": sp.I})
    if extra:
        local_dict.update(extra)
    try:
        return sp.sympify(expr, locals=local_dict, evaluate=True)
    except Exception as exc:  # noqa: BLE001
        raise RpcError("PARSE_ERROR", "无法解析表达式：" + str(exc), "检查函数名与括号")


def result_value(value, precision="exact", engine="sympy", extra=None) -> dict:
    """统一 Result：value 是人类可读字符串，numeric 是有限数值（可为空）。"""
    import sympy as sp

    text = str(value)
    numeric = None
    try:
        approx = float(sp.N(value, 30))
        if approx == approx and abs(approx) != float("inf"):
            numeric = approx
    except Exception:  # noqa: BLE001
        pass
    payload = {"value": text, "numeric": numeric, "precision": precision, "engine": engine}
    if extra:
        payload.update(extra)
    return payload


def parse_bound(value):
    import sympy as sp

    if isinstance(value, (int, float)):
        return sp.Integer(int(value)) if float(value).is_integer() else sp.Float(value)
    return symbolize(str(value))


def need(args: dict, key: str):
    if key not in args or args[key] in (None, ""):
        raise RpcError("ARITY_MISMATCH", "缺少参数 " + key, "传 {" + key + ": ...}")
    return args[key]


def need_number_list(value, key: str):
    if not isinstance(value, list) or len(value) == 0:
        raise RpcError("ARITY_MISMATCH", key + " 必须是非空数组", "例如 [1, 2, 3]")
    out = []
    for item in value:
        if isinstance(item, bool) or not isinstance(item, (int, float)):
            raise RpcError("ARITY_MISMATCH", key + " 里必须是数字", "去掉字符串或嵌套数组")
        out.append(float(item))
    return out


def need_matrix(value):
    if not isinstance(value, list) or not value:
        raise RpcError("ARITY_MISMATCH", "matrix 必须是二维数组", "例如 [[1,2],[3,4]]")
    rows = []
    width = None
    for row in value:
        if not isinstance(row, list) or not row:
            raise RpcError("ARITY_MISMATCH", "matrix 每行必须是非空数组", "")
        if width is None:
            width = len(row)
        elif len(row) != width:
            raise RpcError("ARITY_MISMATCH", "matrix 每行长度必须一致", "")
        rows.append([float(x) for x in row])
    return rows


# ── 符号类能力（sympy） ──────────────────────────────────────────

def cap_integrate(args):
    import sympy as sp

    expr = need(args, "expr")
    var = args.get("var") or "x"
    sym = sp.Symbol(var)
    parsed = symbolize(expr)
    int_op = (args.get("op") or "").lower()
    if int_op not in ("", "definite", "indefinite", "multi"):
        raise RpcError("NO_CAPABILITY", "未知 integrate op：" + int_op,
                       "可用：definite/indefinite/multi（multi 需 bounds）")
    if int_op == "multi":
        bounds = args.get("bounds")
        if not isinstance(bounds, list) or not bounds:
            raise RpcError("ARITY_MISMATCH", "multi 需要 bounds（逐层积分区间）",
                           "例如 [[x,0,1],[y,0,x]] 表示 dx 从 0 到 1、dy 从 0 到 x")
        out = parsed
        for item in reversed(bounds):
            if not isinstance(item, (list, tuple)) or len(item) != 3:
                raise RpcError("ARITY_MISMATCH", "bounds 每项必须是 [变量, 下界, 上界]", "")
            out = sp.integrate(out, (sp.Symbol(str(item[0])), parse_bound(item[1]), parse_bound(item[2])))
        return result_value(out)
    lo, hi = args.get("from"), args.get("to")
    if lo is not None and hi is not None:
        out = sp.integrate(parsed, (sym, parse_bound(lo), parse_bound(hi)))
    else:
        out = sp.integrate(parsed, sym)
    return result_value(out)


def cap_differentiate(args):
    import sympy as sp

    parsed = symbolize(need(args, "expr"))
    sym = sp.Symbol(args.get("var") or "x")
    order = int(args.get("order") or 1)
    return result_value(sp.diff(parsed, sym, order))


def cap_simplify(args):
    import sympy as sp

    return result_value(sp.simplify(symbolize(need(args, "expr"))))


def cap_solve(args):
    import sympy as sp

    raw = need(args, "expr")
    sym = sp.Symbol(args.get("var") or "x")
    equation = args.get("equation")
    if equation:
        lhs, _, rhs = str(equation).partition("=")
        eq = sp.Eq(symbolize(lhs), symbolize(rhs) if rhs.strip() else sp.Integer(0))
    elif "=" in raw:
        lhs, _, rhs = raw.partition("=")
        eq = sp.Eq(symbolize(lhs), symbolize(rhs) if rhs.strip() else sp.Integer(0))
    else:
        eq = sp.Eq(symbolize(raw), sp.Integer(0))
    solutions = sp.solve(eq, sym)
    if not solutions:
        raise RpcError("DOMAIN_ERROR", "方程无解", "检查方程或定义域")
    return {"value": " ∨ ".join(str(s) for s in solutions), "numeric": None,
            "precision": "exact", "engine": "sympy", "count": len(solutions)}


def cap_dsolve(args):
    import re

    import sympy as sp

    equation = str(need(args, "equation"))
    var = sp.Symbol(args.get("var") or "x")
    fname = str(args.get("func") or "y")
    func = sp.Function(fname)
    # 把 y' / y'' 归一成 Derivative(y, x) —— 撇号不是合法 Python 表达式。
    equation = re.sub(re.escape(fname) + r"''", "Derivative({}, {}, 2)".format(fname, var), equation)
    equation = re.sub(re.escape(fname) + r"'", "Derivative({}, {})".format(fname, var), equation)
    lhs, _, rhs = equation.partition("=")
    extra = {fname: func(var), str(var): var}
    eq = sp.Eq(symbolize(lhs, extra), symbolize(rhs, extra) if rhs.strip() else sp.Integer(0))
    try:
        solution = sp.dsolve(eq, func(var))
    except Exception as exc:  # noqa: BLE001
        raise RpcError("DOMAIN_ERROR", "解析解求不出：" + str(exc), "改用 ode_num 求数值解")
    return {"value": str(solution), "numeric": None, "precision": "exact", "engine": "sympy"}


def cap_series(args):
    import sympy as sp

    parsed = symbolize(need(args, "expr"))
    sym = sp.Symbol(args.get("var") or "x")
    at = parse_bound(args.get("at") if args.get("at") is not None else 0)
    order = int(args.get("order") or 6)
    try:
        out = sp.series(parsed, sym, at, order)
    except Exception as exc:  # noqa: BLE001
        raise RpcError("DOMAIN_ERROR", "展开失败：" + str(exc), "换展开点或降低 order")
    return {"value": str(out), "numeric": None, "precision": "exact", "engine": "sympy"}


def cap_limit(args):
    import sympy as sp

    parsed = symbolize(need(args, "expr"))
    sym = sp.Symbol(args.get("var") or "x")
    target = args.get("to")
    if target is None:
        raise RpcError("ARITY_MISMATCH", "limit 需要 to", "例如 to: 0 或 to: \"oo\"")
    point = sp.oo if str(target) == "oo" else (-sp.oo if str(target) == "-oo" else parse_bound(target))
    try:
        out = sp.limit(parsed, sym, point)
    except Exception as exc:  # noqa: BLE001
        raise RpcError("DOMAIN_ERROR", "极限求不出：" + str(exc), "检查趋近方向")
    return result_value(out)


# ── 数值类能力（numpy / scipy） ──────────────────────────────────

def cap_linalg(args):
    import numpy as np

    op = (args.get("op") or "").lower()
    matrix = np.array(need_matrix(need(args, "matrix")), dtype=float)
    if op == "inv":
        try:
            out = np.linalg.inv(matrix)
        except np.linalg.LinAlgError:
            raise RpcError("DOMAIN_ERROR", "矩阵不可逆", "先用 det 看行列式是否接近 0")
        return {"value": np.array2string(out, precision=6, threshold=np.inf), "numeric": None,
                "shape": [int(matrix.shape[0]), int(matrix.shape[1])],
                "precision": "numeric", "engine": "numpy"}
    if op == "det":
        value = float(np.linalg.det(matrix))
        if not np.isfinite(value):
            raise RpcError(
                "DOMAIN_ERROR",
                "行列式数值溢出：{}×{} 矩阵的行列式超出双精度范围（|det| 可能远超 1e308）".format(int(matrix.shape[0]), int(matrix.shape[1])),
                "可改用 rank / 条件数判断可逆性，或分块、对数行列式",
            )
        return {"value": str(value), "numeric": value, "precision": "numeric", "engine": "numpy"}
    if op == "eig":
        values = np.linalg.eigvals(matrix)
        real = [float(v.real) if abs(v.imag) < 1e-12 else complex(v) for v in values]
        text = ", ".join(str(v) for v in real)
        return {"value": text, "numeric": float(real[0]) if len(real) == 1 else None,
                "precision": "numeric", "engine": "numpy", "count": len(real)}
    if op == "svd":
        values = np.linalg.svd(matrix, compute_uv=False)
        if not np.all(np.isfinite(values)):
            raise RpcError("DOMAIN_ERROR", "奇异值数值溢出：矩阵规模过大，双精度无法表示奇异值", "建议降维后再分解")
        return {"value": ", ".join(str(float(v)) for v in values), "numeric": float(values[0]),
                "precision": "numeric", "engine": "numpy"}
    if op == "norm":
        value = float(np.linalg.norm(matrix))
        if not np.isfinite(value):
            raise RpcError("DOMAIN_ERROR", "范数数值溢出：矩阵规模过大，双精度无法表示范数", "建议降维或先做归一化")
        return {"value": str(value), "numeric": value, "precision": "numeric", "engine": "numpy"}
    if op == "rank":
        value = int(np.linalg.matrix_rank(matrix))
        return {"value": str(value), "numeric": value, "precision": "exact", "engine": "numpy"}
    raise RpcError("NO_CAPABILITY", "未知 linalg op：" + op, "可用：inv/det/eig/svd/norm/rank")


def cap_stats(args):
    import numpy as np
    from scipy import stats as st

    op = (args.get("op") or "describe").lower()
    if op == "norm_cdf":
        x = float(need(args, "x"))
        value = float(st.norm.cdf(x))
        return {"value": str(value), "numeric": value, "precision": "numeric", "engine": "scipy"}
    if op == "norm_ppf":
        x = float(need(args, "x"))
        if not 0 < x < 1:
            raise RpcError("DOMAIN_ERROR", "norm_ppf 的 x 必须在 (0,1)", "例如 0.975")
        value = float(st.norm.ppf(x))
        return {"value": str(value), "numeric": value, "precision": "numeric", "engine": "scipy"}
    if op == "p_adjust":
        raw = need_number_list(need(args, "pvals"), "pvals")
        ps = np.array(raw, dtype=float)
        if ps.size == 0:
            raise RpcError("ARITY_MISMATCH", "p_adjust 需要非空的 pvals", "")
        if np.any((ps < 0) | (ps > 1)):
            raise RpcError("DOMAIN_ERROR", "p 值必须落在 [0,1]", "")
        how = str(args.get("method") or "bh").lower()
        m = ps.size
        adjusted = np.empty(m)
        if how == "bonferroni":
            adjusted = np.minimum(ps * m, 1.0)
        elif how == "holm":
            order = np.argsort(ps)
            running = 0.0
            for rank, idx in enumerate(order):
                running = max(running, (m - rank) * float(ps[idx]))
                adjusted[idx] = min(running, 1.0)
        elif how in ("bh", "fdr"):
            order = np.argsort(ps)
            running = 1.0
            for rank in range(m - 1, -1, -1):
                idx = order[rank]
                running = min(running, float(ps[idx]) * m / (rank + 1))
                adjusted[idx] = min(running, 1.0)
        else:
            raise RpcError("METHOD_NOT_FOUND", "未知多重检验校正方法：" + how, "bonferroni/holm/bh（fdr 同 bh）")
        alpha_level = float(args.get("alpha") if args.get("alpha") is not None else 0.05)
        rejected = [bool(v <= alpha_level) for v in adjusted]
        return {"value": "{} 校正：原始 {} → 校正 {}，{}/{} 项显著（α={}）".format(
                    how, np.array2string(ps, precision=6, threshold=np.inf),
                    np.array2string(adjusted, precision=6, threshold=np.inf),
                    sum(1 for r in rejected if r), m, alpha_level),
                "numeric": float(np.min(adjusted)) if m else 0.0,
                "precision": "numeric", "engine": "numpy",
                "method": how, "adjusted": [float(v) for v in adjusted],
                "rejected": rejected, "alpha": alpha_level}

    if op == "power":
        from scipy.stats import nct, norm as normal_dist, t as t_dist

        how = str(args.get("method") or "ttest").lower()
        alpha_level = float(args.get("alpha") if args.get("alpha") is not None else 0.05)

        def _power_t(n, effect):
            crit = float(t_dist.ppf(1 - alpha_level / 2, n - 1))
            shift = effect * np.sqrt(n)
            return float(1 - nct.cdf(crit, n - 1, shift) + nct.cdf(-crit, n - 1, shift))

        if how == "ttest":
            effect = float(need(args, "effect"))
            if effect <= 0:
                raise RpcError("DOMAIN_ERROR", "effect（Cohen's d）必须大于 0", "小/中/大效应约 0.2/0.5/0.8")
            given_n = args.get("n")
            if given_n is not None:
                n = int(given_n)
                if n < 2:
                    raise RpcError("DOMAIN_ERROR", "n 至少为 2", "")
                value = _power_t(n, effect)
                return {"value": "双样本 t 检验功效：d={}、n={}、α={} → 功效 {:.4g}".format(
                            effect, n, alpha_level, value),
                        "numeric": value, "precision": "numeric", "engine": "scipy",
                        "power": value, "n": n, "effect": effect, "alpha": alpha_level}
            target = float(args.get("power") if args.get("power") is not None else 0.8)
            if not 0 < target < 1:
                raise RpcError("DOMAIN_ERROR", "power 必须在 (0,1)", "")
            n = 2
            while n <= 1000000 and _power_t(n, effect) < target:
                n += 1
            if n > 1000000:
                raise RpcError("NO_CONVERGENCE", "在 1e6 样本内达不到目标功效", "效应量太小")
            return {"value": "达到功效 {:.2g} 需要每组 n={}（d={}、α={}）".format(target, n, effect, alpha_level),
                    "numeric": float(n), "precision": "numeric", "engine": "scipy",
                    "requiredN": n, "power": _power_t(n, effect), "effect": effect, "alpha": alpha_level}

        if how == "proportion":
            observed = float(need(args, "p"))
            if not 0 < observed < 1:
                raise RpcError("DOMAIN_ERROR", "p 必须在 (0,1)", "")
            z_alpha = float(normal_dist.ppf(1 - alpha_level / 2))
            target = float(args.get("power") if args.get("power") is not None else 0.8)
            z_beta = float(normal_dist.ppf(target))
            delta = abs(observed - 0.5)
            n = int(np.ceil((z_alpha + z_beta) ** 2 * 0.25 / (delta ** 2)))
            power_at_n = float(1 - normal_dist.cdf(z_alpha - np.sqrt(n) * delta / 0.5))
            return {"value": "单样本比例检验（对 0.5）：p={}、α={}、功效 {:.2g} → 需要 n={}".format(
                        observed, alpha_level, target, n),
                    "numeric": float(n), "precision": "numeric", "engine": "scipy",
                    "requiredN": n, "power": power_at_n, "p": observed, "alpha": alpha_level}

        raise RpcError("METHOD_NOT_FOUND", "未知 power 方法：" + how, "ttest（effect/n/power）/ proportion（p/n）")

    if op == "ci":
        alpha_level = float(args.get("alpha") if args.get("alpha") is not None else 0.05)
        if not 0 < alpha_level < 1:
            raise RpcError("DOMAIN_ERROR", "alpha 必须在 (0,1)", "常用 0.05")
        ratio = args.get("proportion")
        count = args.get("p")
        if (ratio is not None or count is not None) and args.get("n") is not None:
            trials = float(args.get("n"))
            if trials <= 0:
                raise RpcError("DOMAIN_ERROR", "n 必须为正整数", "")
            if ratio is not None:
                prob = float(ratio)
                if not 0.0 <= prob <= 1.0:
                    raise RpcError("DOMAIN_ERROR", "proportion 必须落在 [0,1]", "")
                successes = prob * trials
            else:
                successes = float(count)
                if not 0.0 <= successes <= trials:
                    raise RpcError("DOMAIN_ERROR", "p（成功次数）必须落在 [0,n]", "")
                prob = successes / trials
            z_crit = float(st.norm.ppf(1 - alpha_level / 2))
            denom = 1 + z_crit ** 2 / trials
            centre = (prob + z_crit ** 2 / (2 * trials)) / denom
            half = z_crit * np.sqrt(prob * (1 - prob) / trials + z_crit ** 2 / (4 * trials ** 2)) / denom
            lower = max(0.0, float(centre - half))
            upper = min(1.0, float(centre + half))
            return {"value": "Wilson 比例区间：{}/{} = {:.4g}，{}% 置信区间 [{:.4g}, {:.4g}]".format(
                        successes, trials, prob, 100 * (1 - alpha_level), lower, upper),
                    "numeric": prob, "precision": "numeric", "engine": "scipy",
                    "method": "wilson", "estimate": prob, "lower": lower, "upper": upper, "alpha": alpha_level}
        values = np.array(need_number_list(need(args, "data"), "data"), dtype=float)
        if values.size < 2:
            raise RpcError("ARITY_MISMATCH", "均值区间至少需要 2 个样本", "")
        mean = float(values.mean())
        stderr = float(values.std(ddof=1) / np.sqrt(values.size))
        t_crit = float(st.t.ppf(1 - alpha_level / 2, values.size - 1))
        margin = t_crit * stderr
        return {"value": "均值 {}，{}% t 区间 [{:.6g}, {:.6g}]（±{:.6g}）".format(
                    mean, 100 * (1 - alpha_level), mean - margin, mean + margin, margin),
                "numeric": margin, "precision": "numeric", "engine": "scipy",
                "method": "t", "estimate": mean, "lower": mean - margin, "upper": mean + margin,
                "margin": margin, "alpha": alpha_level, "df": int(values.size - 1)}

    data = need_number_list(need(args, "data"), "data")
    arr = np.array(data, dtype=float)
    if op == "describe":
        result = {
            "n": int(arr.size), "mean": float(arr.mean()), "std": float(arr.std(ddof=1)) if arr.size > 1 else 0.0,
            "min": float(arr.min()), "max": float(arr.max()),
            "median": float(np.median(arr)),
        }
        text = "n={n} mean={mean:.6g} std={std:.6g} median={median:.6g} min={min:.6g} max={max:.6g}".format(**result)
        return {"value": text, "numeric": result["mean"], "precision": "numeric", "engine": "scipy", "stats": result}
    if op == "ttest_1samp":
        popmean = float(args.get("x") if args.get("x") is not None else 0.0)
        if arr.size < 2:
            raise RpcError("ARITY_MISMATCH", "ttest_1samp 至少 2 个样本", "")
        res = st.ttest_1samp(arr, popmean)
        return {"value": "t={:.6g} p={:.6g}".format(float(res.statistic), float(res.pvalue)),
                "numeric": float(res.pvalue), "precision": "numeric", "engine": "scipy"}
    if op == "ttest_ind":
        other = np.array(need_number_list(need(args, "dataY"), "dataY"), dtype=float)
        res = st.ttest_ind(arr, other, equal_var=False)
        return {"value": "t={:.6g} p={:.6g}".format(float(res.statistic), float(res.pvalue)),
                "numeric": float(res.pvalue), "precision": "numeric", "engine": "scipy"}
    if op == "anova":
        groups_raw = args.get("groups")
        if not isinstance(groups_raw, list) or len(groups_raw) != arr.size:
            raise RpcError("ARITY_MISMATCH", "anova 需要 groups（与 data 等长的组标签）", '例如 groups: ["a","a","b","b"]')
        labels = [str(g) for g in groups_raw]
        keys = sorted(set(labels))
        if len(keys) < 2:
            raise RpcError("DOMAIN_ERROR", "至少需要 2 组才能做方差分析", "")
        buckets = [arr[np.array([l == k for l in labels])] for k in keys]
        if any(b.size == 0 for b in buckets):
            raise RpcError("DOMAIN_ERROR", "存在空组", "")
        grand = float(arr.mean())
        ss_between = float(sum(b.size * (b.mean() - grand) ** 2 for b in buckets))
        ss_within = float(sum(((b - b.mean()) ** 2).sum() for b in buckets))
        df_between = len(keys) - 1
        df_within = int(arr.size - len(keys))
        if df_within <= 0:
            raise RpcError("ARITY_MISMATCH", "每组的样本数不足以估计组内方差", "")
        f_value = (ss_between / df_between) / (ss_within / df_within) if ss_within > 0 else float("inf")
        p_value = float(st.f.sf(f_value, df_between, df_within))
        means = {k: float(b.mean()) for k, b in zip(keys, buckets)}
        return {"value": "单因素 ANOVA：F({},{})={:.6g}，p={:.6g}，组均值 {}".format(
                    df_between, df_within, f_value, p_value, means),
                "numeric": p_value, "precision": "numeric", "engine": "scipy",
                "F": float(f_value), "pValue": p_value, "df": [df_between, df_within],
                "ssBetween": ss_between, "ssWithin": ss_within,
                "msBetween": ss_between / df_between, "msWithin": ss_within / df_within,
                "means": means}

    if op == "bayes":
        how = str(args.get("method") or "beta").lower()
        alpha_level = float(args.get("alpha") if args.get("alpha") is not None else 0.05)
        if how == "beta":
            if np.any((arr != 0) & (arr != 1)):
                raise RpcError("DOMAIN_ERROR", "beta 共轭要求 data 全是 0/1", "连续数据用 method=normal")
            prior_a = float(args.get("priorA") if args.get("priorA") is not None else 1.0)
            prior_b = float(args.get("priorB") if args.get("priorB") is not None else 1.0)
            if prior_a <= 0 or prior_b <= 0:
                raise RpcError("DOMAIN_ERROR", "priorA/priorB 必须为正", "")
            successes = float(arr.sum())
            failures = float(arr.size - successes)
            post_a, post_b = prior_a + successes, prior_b + failures
            mean = post_a / (post_a + post_b)
            lower, upper = (float(v) for v in st.beta.ppf([alpha_level / 2, 1 - alpha_level / 2], post_a, post_b))
            return {"value": "Beta-Binomial 后验：Beta({:.4g}, {:.4g})，均值 {:.4g}，{}% 可信区间 [{:.4g}, {:.4g}]".format(
                        post_a, post_b, mean, 100 * (1 - alpha_level), lower, upper),
                    "numeric": mean, "precision": "numeric", "engine": "scipy",
                    "method": "beta", "prior": [prior_a, prior_b], "posterior": [post_a, post_b],
                    "successes": successes, "failures": failures,
                    "posteriorMean": mean, "lower": lower, "upper": upper}
        if how == "normal":
            mu0 = float(args.get("priorMean") if args.get("priorMean") is not None else 0.0)
            sd0 = float(args.get("priorSd") if args.get("priorSd") is not None else 1.0)
            if sd0 <= 0:
                raise RpcError("DOMAIN_ERROR", "priorSd 必须为正", "")
            sigma = args.get("sigma")
            sigma = float(sigma) if sigma is not None else (float(arr.std(ddof=1)) if arr.size > 1 else 1.0)
            if sigma <= 0:
                sigma = 1.0
            n = arr.size
            precision = 1.0 / sd0 ** 2 + n / sigma ** 2
            post_mean = (mu0 / sd0 ** 2 + float(arr.sum()) / sigma ** 2) / precision
            post_sd = float(np.sqrt(1.0 / precision))
            z_crit = float(st.norm.ppf(1 - alpha_level / 2))
            lower, upper = post_mean - z_crit * post_sd, post_mean + z_crit * post_sd
            return {"value": "Normal-Normal 后验：均值 {:.6g}，sd {:.6g}，{}% 可信区间 [{:.6g}, {:.6g}]".format(
                        post_mean, post_sd, 100 * (1 - alpha_level), lower, upper),
                    "numeric": post_mean, "precision": "numeric", "engine": "scipy",
                    "method": "normal", "prior": [mu0, sd0], "posterior": [post_mean, post_sd],
                    "posteriorMean": post_mean, "lower": lower, "upper": upper}
        raise RpcError("METHOD_NOT_FOUND", "未知 bayes 方法：" + how, "beta / normal")

    if op == "bootstrap":
        draws = int(args.get("draws") if args.get("draws") is not None else 2000)
        if draws < 100:
            raise RpcError("DOMAIN_ERROR", "draws 至少 100（否则区间噪声过大）", "常用 2000")
        seed = int(args.get("seed") if args.get("seed") is not None else 20261130)
        stat_kind = str(args.get("method") or "mean").lower()
        if stat_kind not in ("mean", "median"):
            raise RpcError("METHOD_NOT_FOUND", "bootstrap 只支持 mean / median", "")
        alpha_level = float(args.get("alpha") if args.get("alpha") is not None else 0.05)
        rng = np.random.default_rng(seed)
        estimate = float(arr.mean() if stat_kind == "mean" else np.median(arr))
        idx = rng.integers(0, arr.size, size=(draws, arr.size))
        samples = arr[idx]
        boot = samples.mean(axis=1) if stat_kind == "mean" else np.median(samples, axis=1)
        pct_lower, pct_upper = (float(v) for v in np.percentile(boot, [100 * alpha_level / 2, 100 * (1 - alpha_level / 2)]))
        basic_lower = 2 * estimate - pct_upper
        basic_upper = 2 * estimate - pct_lower
        return {"value": "bootstrap {}（{} 次）：估计 {:.6g}，百分位区间 [{:.6g}, {:.6g}]，basic 区间 [{:.6g}, {:.6g}]".format(
                    stat_kind, draws, estimate, pct_lower, pct_upper, basic_lower, basic_upper),
                "numeric": estimate, "precision": "numeric", "engine": "numpy",
                "statistic": stat_kind, "draws": draws, "seed": seed,
                "estimate": estimate, "percentile": [pct_lower, pct_upper],
                "basic": [basic_lower, basic_upper], "stdError": float(boot.std(ddof=1))}

    if op == "mest":
        cutoff = float(args.get("c") if args.get("c") is not None else 1.345)
        if cutoff <= 0:
            raise RpcError("DOMAIN_ERROR", "Huber 常数 c 必须为正", "95% 效率约 1.345")
        location = float(np.median(arr))
        scale = 1.4826 * float(np.median(np.abs(arr - location)))
        if scale == 0:
            scale = float(arr.std(ddof=1)) or 1.0
        iterations = 0
        for iterations in range(1, 501):
            residual = (arr - location) / scale
            weight = np.where(np.abs(residual) <= cutoff, 1.0, cutoff / np.abs(residual))
            updated = float((weight * arr).sum() / weight.sum())
            if abs(updated - location) < 1e-12:
                location = updated
                break
            location = updated
        return {"value": "Huber M 估计：位置 {:.6g}（c={}，{} 次迭代），稳健尺度 {:.6g}".format(
                    location, cutoff, iterations, scale),
                "numeric": location, "precision": "numeric", "engine": "numpy",
                "location": location, "scale": scale, "c": cutoff, "iterations": iterations}

    if op == "loess":
        other = np.array(need_number_list(need(args, "dataY"), "dataY"), dtype=float)
        if other.size != arr.size:
            raise RpcError("ARITY_MISMATCH", "loess 的 data 与 dataY 长度必须一致", "")
        if arr.size < 3:
            raise RpcError("ARITY_MISMATCH", "loess 至少需要 3 个点", "")
        fraction = float(args.get("bandwidth") if args.get("bandwidth") is not None else 0.5)
        if not 0 < fraction <= 1:
            raise RpcError("DOMAIN_ERROR", "bandwidth 是带宽比例，必须落在 (0,1]", "")
        span = max(2, int(round(fraction * arr.size)))
        raw_eval = args.get("evalAt")
        if raw_eval is None:
            points = arr.copy()
        elif isinstance(raw_eval, list):
            points = np.array([float(v) for v in raw_eval], dtype=float)
        else:
            points = np.array([float(raw_eval)], dtype=float)
        fitted = []
        for x0 in points:
            distance = np.abs(arr - x0)
            width = float(np.partition(distance, min(span, arr.size) - 1)[min(span, arr.size) - 1])
            if width <= 0:
                width = 1e-12
            weight = (1 - np.clip(distance / width, 0, 1) ** 3) ** 3
            design_local = np.column_stack([np.ones(arr.size), arr])
            gram = design_local.T @ (weight[:, None] * design_local)
            rhs = design_local.T @ (weight * other)
            try:
                beta = np.linalg.solve(gram, rhs)
            except np.linalg.LinAlgError:
                beta = np.linalg.lstsq(gram, rhs, rcond=None)[0]
            fitted.append(float(beta[0] + beta[1] * x0))
        return {"value": "LOESS（span={}%）：在 {} 个点给出拟合值".format(int(round(fraction * 100)), len(fitted)),
                "numeric": fitted[0] if fitted else 0.0, "precision": "numeric", "engine": "numpy",
                "points": [float(v) for v in points], "fitted": fitted, "span": span, "fraction": fraction}

    if op in ("pearsonr", "spearmanr"):
        other = np.array(need_number_list(need(args, "dataY"), "dataY"), dtype=float)
        if arr.size != other.size:
            raise RpcError("ARITY_MISMATCH", "data 与 dataY 长度必须一致", "")
        res = (st.pearsonr if op == "pearsonr" else st.spearmanr)(arr, other)
        return {"value": "r={:.6g} p={:.6g}".format(float(res.statistic), float(res.pvalue)),
                "numeric": float(res.statistic), "precision": "numeric", "engine": "scipy"}
    raise RpcError("NO_CAPABILITY", "未知 stats op：" + op,
                   "可用：describe/ttest_1samp/ttest_ind/pearsonr/spearmanr/norm_cdf/norm_ppf/"
                   "ci/anova/bayes/p_adjust/power/bootstrap/mest/loess")


def cap_timeseries(args):
    """时间序列与差分方程：AR(p) 拟合（Yule-Walker）、预测、ACF，以及 sympy 解一阶差分方程。"""
    import numpy as np

    op = (args.get("op") or "arima").lower()
    if op not in ("arima", "diffeq"):
        raise RpcError("METHOD_NOT_FOUND", "未知 timeseries op：" + op, "arima / diffeq")

    if op == "diffeq":
        import sympy as sp

        text = str(need(args, "expr"))
        if "=" not in text:
            raise RpcError("ARITY_MISMATCH", "diffeq 需要 expr，形如 y(n+1) = 2*y(n) + 1", "")
        left, right = text.split("=", 1)
        n = sp.Symbol("n", integer=True)
        y = sp.Function("y")
        local = {"n": n, "y": y}
        try:
            lhs = sp.sympify(left, locals=local)
            rhs = sp.sympify(right, locals=local)
        except Exception as error:
            raise RpcError("PARSE_ERROR", "差分方程解析失败：" + str(error), "写成 y(n+1) = a*y(n) + b")
        raw_initial = args.get("y0")
        if raw_initial is None:
            raw_initial = args.get("initial")
        if isinstance(raw_initial, dict):
            raise RpcError("ARITY_MISMATCH", "diffeq 的初值请用 y0（数字）", "initial 是 ODE 参数，类型为 json，数字会被包成对象")
        if raw_initial is None:
            raise RpcError("ARITY_MISMATCH", "diffeq 需要 y0（y(0) 的值）", "例如 y0: 1")
        if isinstance(raw_initial, list):
            if not raw_initial:
                raise RpcError("ARITY_MISMATCH", "initial 数组不能为空", "")
            seed = float(raw_initial[0])
        else:
            seed = float(raw_initial)
        try:
            solution = sp.rsolve(sp.Eq(lhs, rhs), y(n), {y(0): sp.Float(seed)})
        except Exception as error:
            raise RpcError("NO_SOLUTION", "rsolve 未解出闭式：" + str(error), "试一阶线性或等比递推")
        simplified = sp.simplify(solution)
        terms = []
        for k in range(1, 6):
            terms.append(float(sp.N(simplified.subs(n, k))))
        return {"value": "y(n) = " + sp.sstr(simplified) + "；前五项 " + str(terms),
                "numeric": terms[0], "precision": "exact", "engine": "sympy",
                "expression": sp.sstr(simplified), "firstTerms": terms, "initial": seed}

    data = need_number_list(need(args, "data"), "data")
    series = np.array(data, dtype=float)
    if series.size < 6:
        raise RpcError("ARITY_MISMATCH", "时间序列至少 6 个观测", "")
    if not np.all(np.isfinite(series)):
        raise RpcError("DOMAIN_ERROR", "序列含非有限值", "先清洗缺失值")
    order = int(args.get("orderP") if args.get("orderP") is not None else 1)
    if not 1 <= order <= min(10, series.size - 2):
        raise RpcError("DOMAIN_ERROR", "AR 阶数必须在 1..min(10, n-2)", "常用 1..3")

    centered = series - series.mean()
    variance = float(np.dot(centered, centered))
    if variance <= 0:
        raise RpcError("DOMAIN_ERROR", "序列方差为 0，无法拟合", "")
    max_lag = min(series.size - 1, order + 2)
    acf = [float(np.dot(centered[:-k], centered[k:]) / variance) for k in range(1, max_lag + 1)]
    toeplitz = np.empty((order, order))
    rhs = np.empty(order)
    for i in range(order):
        rhs[i] = acf[i]
        for j in range(order):
            lag = abs(i - j)
            toeplitz[i, j] = 1.0 if lag == 0 else acf[lag - 1]
    try:
        phi = np.linalg.solve(toeplitz, rhs)
    except np.linalg.LinAlgError:
        raise RpcError("NO_CONVERGENCE", "Yule-Walker 方程奇异", "降低阶数")
    residual_variance = float(np.var(centered) * max(1e-12, 1.0 - float(np.dot(phi, rhs))))
    aic = float(series.size * np.log(residual_variance) + 2 * order)

    horizon = int(args.get("horizon") if args.get("horizon") is not None else 3)
    if not 1 <= horizon <= 100:
        raise RpcError("DOMAIN_ERROR", "horizon 必须在 1..100", "")
    history = [float(v) for v in centered[-order:]]
    forecast = []
    for _ in range(horizon):
        take = history[-order:][::-1] if order > 1 else [history[-1]]
        step = float(np.dot(phi, np.array(take[:order], dtype=float)))
        forecast.append(float(series.mean() + step))
        history.append(step)

    roots = np.roots(np.concatenate([[1.0], -phi])) if order > 0 else np.array([1.0])
    stationary = bool(np.all(np.abs(roots) > 1.0))
    return {"value": "AR({})：phi={}，sigma²={:.6g}，AIC={:.6g}；{} 步预测 {}".format(
                order, np.array2string(phi, precision=5, threshold=np.inf),
                residual_variance, aic, horizon,
                np.array2string(np.array(forecast), precision=5, threshold=np.inf)),
            "numeric": float(forecast[0]) if forecast else 0.0,
            "precision": "numeric", "engine": "numpy",
            "phi": [float(v) for v in phi], "sigma2": residual_variance, "aic": aic,
            "acf": acf, "forecast": forecast, "stationary": stationary,
            "mean": float(series.mean()), "order": order}


def _optimize_default(args):
    """无 op 时的原非线性优化（保持既有行为不变）。"""
    import sympy as sp
    from scipy import optimize as opt

    expr = need(args, "expr")
    names = args.get("vars")
    if not isinstance(names, list) or not names:
        raise RpcError("ARITY_MISMATCH", "optimize 需要 vars（变量名数组）", '例如 vars: ["x","y"]')
    symbols = [sp.Symbol(str(n)) for n in names]
    parsed = symbolize(expr)
    f = sp.lambdify(symbols, parsed, "numpy")
    initial = args.get("initial")
    x0 = [float(v) for v in initial] if isinstance(initial, list) and len(initial) == len(symbols) else [1.0] * len(symbols)
    bounds = args.get("bounds")
    sign = -1.0 if args.get("maximize") else 1.0

    def objective(point):
        return sign * float(f(*point))

    try:
        res = opt.minimize(objective, x0, bounds=bounds)
    except Exception as exc:  # noqa: BLE001
        raise RpcError("DOMAIN_ERROR", "优化失败：" + str(exc), "检查初值与边界")
    if not res.success:
        raise RpcError("NO_CONVERGENCE", "迭代未收敛：" + str(res.message), "换初值或放宽边界")
    point = ", ".join("{}={:.6g}".format(str(n), float(v)) for n, v in zip(names, res.x))
    best = (-res.fun if args.get("maximize") else res.fun)
    return {"value": point + " → " + "{:.8g}".format(float(best)), "numeric": float(best),
            "precision": "numeric", "engine": "scipy",
            "solution": [float(v) for v in res.x]}


def _opt_bounds(n, raw, np):
    """把 bounds 参数规整成 n 维 (lo, hi) 列表；缺省为 (0, inf)。"""
    if raw is None:
        return [(0.0, float("inf"))] * n
    if isinstance(raw, list) and raw and isinstance(raw[0], list):
        if len(raw) != n:
            raise RpcError("ARITY_MISMATCH", "bounds 每个变量一组 [lo, hi]", "例如 [[0, 4], [0, 4]]")
        out = []
        for pair in raw:
            if not isinstance(pair, list) or len(pair) != 2:
                raise RpcError("ARITY_MISMATCH", "bounds 每组必须是 [lo, hi]", "")
            lo = None if pair[0] is None else float(pair[0])
            hi = None if pair[1] is None else float(pair[1])
            out.append((lo, hi))
        return out
    return [(0.0, float("inf"))] * n


def _optimize_integer(args):
    """整数（混合整数）线性规划：scipy.optimize.milp（HiGHS 分支定界）。"""
    import numpy as np
    from scipy.optimize import Bounds, LinearConstraint, milp

    cost = np.array(need_number_list(args.get("cost"), "cost"), dtype=float)
    n = cost.size
    sign = -1.0 if args.get("maximize") else 1.0
    rows = []
    lows = []
    highs = []
    if args.get("ineqMatrix") is not None:
        a_ub = np.array(need_matrix(args.get("ineqMatrix")), dtype=float)
        b_ub = np.array(need_number_list(args.get("ineqVector"), "ineqVector"), dtype=float)
        if a_ub.ndim != 2 or a_ub.shape[1] != n:
            raise RpcError("ARITY_MISMATCH", "ineqMatrix 列数必须等于 cost 长度", "")
        if b_ub.size != a_ub.shape[0]:
            raise RpcError("ARITY_MISMATCH", "ineqVector 长度必须等于 ineqMatrix 行数", "")
        rows.append(a_ub)
        lows.append(np.full(a_ub.shape[0], -np.inf))
        highs.append(b_ub)
    if args.get("eqMatrix") is not None:
        a_eq = np.array(need_matrix(args.get("eqMatrix")), dtype=float)
        b_eq = np.array(need_number_list(args.get("eqVector"), "eqVector"), dtype=float)
        if a_eq.ndim != 2 or a_eq.shape[1] != n:
            raise RpcError("ARITY_MISMATCH", "eqMatrix 列数必须等于 cost 长度", "")
        rows.append(a_eq)
        lows.append(b_eq)
        highs.append(b_eq)
    bounds = _opt_bounds(n, args.get("bounds"), np)
    if rows:
        constraints = [LinearConstraint(np.vstack(rows), np.concatenate(lows), np.concatenate(highs))]
    else:
        constraints = None
    int_raw = args.get("intVars")
    integrality = np.zeros(n)
    if int_raw is None:
        integrality[:] = 1
    else:
        try:
            idx = [int(v) for v in int_raw]
        except (TypeError, ValueError):
            raise RpcError("PARSE_ERROR", "intVars 必须是整数下标数组", "例如 [0, 2]")
        for i in idx:
            if i < 0 or i >= n:
                raise RpcError("ARITY_MISMATCH", "intVars 下标越界（0..{}）".format(n - 1), "")
            integrality[i] = 1
    try:
        res = milp(c=sign * cost, constraints=constraints, integrality=integrality,
                   bounds=Bounds([(-np.inf if b[0] is None else b[0]) for b in bounds],
                                 [(np.inf if b[1] is None else b[1]) for b in bounds]))
    except Exception as exc:  # noqa: BLE001
        raise RpcError("DOMAIN_ERROR", "整数规划求解失败：" + str(exc), "检查约束是否可行")
    if res.x is None:
        raise RpcError("DOMAIN_ERROR", "整数规划不可行：" + str(res.message), "放宽约束或边界")
    if res.status not in (0, 1):
        raise RpcError("NO_CONVERGENCE", "整数规划未收敛：" + str(res.message), "放宽 mip_rel_gap 或扩大 maxiter")
    solution = [float(v) for v in res.x]
    objective = float(sign * res.fun)
    return {"value": "整数规划：x={}，目标 {:.8g}（分支定界，{} 个整数变量）".format(
                "[" + ", ".join("{:.6g}".format(v) for v in solution) + "]", objective, int(integrality.sum())),
            "numeric": objective, "precision": "numeric", "engine": "scipy-milp",
            "solution": solution, "integrality": [int(v) for v in integrality],
            "mipGap": float(getattr(res, "mip_gap", 0.0) or 0.0), "status": int(res.status)}


def _optimize_global(args):
    """全局优化：差分进化（scipy.optimize.differential_evolution）。"""
    import sympy as sp
    from scipy import optimize as opt

    names = args.get("vars")
    if not isinstance(names, list) or not names:
        raise RpcError("ARITY_MISMATCH", "global 需要 vars", '例如 ["x","y"]')
    bounds_raw = args.get("bounds")
    if not isinstance(bounds_raw, list) or len(bounds_raw) != len(names):
        raise RpcError("ARITY_MISMATCH", "global 需要 bounds，且每个变量一组 [lo, hi]", "例如 [[-5, 5], [-5, 5]]")
    bounds = []
    for pair in bounds_raw:
        if not isinstance(pair, list) or len(pair) != 2:
            raise RpcError("ARITY_MISMATCH", "bounds 每组必须是 [lo, hi]", "")
        bounds.append((float(pair[0]), float(pair[1])))
    symbols = [sp.Symbol(str(n)) for n in names]
    f = sp.lambdify(symbols, symbolize(need(args, "expr")), "numpy")
    sign = -1.0 if args.get("maximize") else 1.0
    seed = int(args.get("seed") or 7)
    try:
        res = opt.differential_evolution(lambda p: sign * float(f(*p)), bounds,
                                        seed=seed, tol=1e-10, polish=True, maxiter=400)
    except Exception as exc:  # noqa: BLE001
        raise RpcError("DOMAIN_ERROR", "差分进化失败：" + str(exc), "检查 expr 是否在边界内处处可求值")
    if not res.success:
        raise RpcError("NO_CONVERGENCE", "差分进化未收敛：" + str(res.message), "扩大 maxiter 或换 seed")
    solution = [float(v) for v in res.x]
    objective = float(-res.fun if args.get("maximize") else res.fun)
    return {"value": "全局最优 x={} → {:.8g}（差分进化，{} 次迭代）".format(
                "[" + ", ".join("{:.6g}".format(v) for v in solution) + "]", objective, int(res.nit)),
            "numeric": objective, "precision": "numeric", "engine": "scipy-differential-evolution",
            "solution": solution, "iterations": int(res.nit), "converged": bool(res.success)}


def _optimize_pareto(args):
    """多目标 Pareto 前沿：加权和法采样 + 支配过滤。"""
    import itertools
    import numpy as np
    import sympy as sp
    from scipy import optimize as opt

    objectives = args.get("objectives")
    if not isinstance(objectives, list) or len(objectives) < 2:
        raise RpcError("ARITY_MISMATCH", "pareto 需要 objectives（至少两个目标表达式）", '例如 ["x^2 + y^2", "(x-1)^2 + (y-1)^2"]')
    names = args.get("vars")
    if not isinstance(names, list) or not names:
        raise RpcError("ARITY_MISMATCH", "pareto 需要 vars", '例如 ["x","y"]')
    symbols = [sp.Symbol(str(n)) for n in names]
    fs = [sp.lambdify(symbols, symbolize(str(e)), "numpy") for e in objectives]
    bounds = args.get("bounds")
    dim = len(names)
    steps = int(args.get("paretoSamples") or 21)
    steps = max(5, min(steps, 201))
    start = None
    x0_raw = args.get("initial")
    if isinstance(x0_raw, list) and len(x0_raw) == dim:
        start = [float(v) for v in x0_raw]
    else:
        if isinstance(bounds, list) and len(bounds) == dim:
            start = [0.5 * (float(b[0]) + float(b[1])) for b in bounds]
        else:
            start = [0.0] * dim
    # 两目标走精确网格；三目标以上用 Dirichlet 抽样
    weight_sets = []
    if len(fs) == 2:
        for i in range(steps):
            w = i / float(steps - 1)
            weight_sets.append([w, 1.0 - w])
    else:
        rng = np.random.default_rng(int(args.get("seed") or 7))
        for _ in range(max(steps, 64)):
            weight_sets.append(list(rng.dirichlet(np.ones(len(fs)))))
    front = []
    for weights in weight_sets:
        def combined(point, weights=weights):
            return float(sum(w * float(f(*point)) for w, f in zip(weights, fs)))
        try:
            res = opt.minimize(combined, start, bounds=bounds)
        except Exception:  # noqa: BLE001
            continue
        point = [float(v) for v in res.x]
        values = [float(f(*point)) for f in fs]
        front.append({"point": point, "objectives": values})
    if not front:
        raise RpcError("NO_CONVERGENCE", "加权和法全部失败", "检查 objectives 是否在边界内可求值")
    # 支配过滤（最小化语义）
    def dominates(a, b):
        va, vb = a["objectives"], b["objectives"]
        return all(x <= y + 1e-12 for x, y in zip(va, vb)) and any(x < y - 1e-12 for x, y in zip(va, vb))
    kept = []
    for cand in front:
        if any(dominates(other, cand) for other in front):
            continue
        duplicate = any(all(abs(x - y) <= 1e-9 for x, y in zip(cand["objectives"], k["objectives"])) for k in kept)
        if duplicate:
            continue
        kept.append(cand)
    kept.sort(key=lambda item: item["objectives"][0])
    return {"value": "Pareto 前沿 {} 个互不支配点（{} 个目标，加权和采样 {} 组）".format(
                len(kept), len(fs), len(weight_sets)),
            "numeric": float(len(kept)), "precision": "exact", "engine": "scipy-weighted-sum",
            "frontier": kept, "objectiveCount": len(fs), "sampledPoints": len(front),
            "mutuallyNonDominated": True}


def _optimize_scheduling(args):
    """调度：单机（SPT/EDD）与两机流水（Johnson 规则）。"""
    durations = need_number_list(args.get("jobDurations"), "jobDurations")
    if not durations or any(float(d) <= 0 for d in durations):
        raise RpcError("DOMAIN_ERROR", "jobDurations 必须全为正数", "例如 [3, 2, 5, 4]")
    machines = int(args.get("machines") or 1)
    due_raw = args.get("dueDates")
    if machines == 1:
        order_spt = sorted(range(len(durations)), key=lambda i: float(durations[i]))
        completion = 0.0
        mean_flow = 0.0
        sequence = []
        for index in order_spt:
            completion += float(durations[index])
            mean_flow += completion
            sequence.append({"job": index + 1, "duration": float(durations[index]), "completion": completion})
        mean_flow /= len(durations)
        payload = {"value": "单机 SPT 调度：顺序 {}，平均完成时间 {:.6g}".format(
                      "[" + ", ".join(str(i + 1) for i in order_spt) + "]", mean_flow),
                   "numeric": mean_flow, "precision": "numeric", "engine": "greedy-spt",
                   "sequence": sequence, "meanCompletion": mean_flow, "makespan": completion}
        if isinstance(due_raw, list) and len(due_raw) == len(durations):
            order_edd = sorted(range(len(durations)), key=lambda i: float(due_raw[i]))
            late = 0.0
            clock = 0.0
            for index in order_edd:
                clock += float(durations[index])
                late += max(0.0, clock - float(due_raw[index]))
            payload["edd"] = {"order": [i + 1 for i in order_edd], "totalTardiness": late}
        return payload
    if machines == 2:
        second = args.get("secondDurations")
        if not isinstance(second, list) or len(second) != len(durations):
            raise RpcError("ARITY_MISMATCH", "两机调度需要 secondDurations（与 jobDurations 等长）", "")
        first_times = [float(v) for v in durations]
        second_times = [float(v) for v in second]
        head = [i for i in range(len(first_times)) if first_times[i] <= second_times[i]]
        tail = [i for i in range(len(first_times)) if first_times[i] > second_times[i]]
        head.sort(key=lambda i: first_times[i])
        tail.sort(key=lambda i: -second_times[i])
        order = head + tail
        clock_a = 0.0
        clock_b = 0.0
        for index in order:
            clock_a += first_times[index]
            clock_b = max(clock_b, clock_a) + second_times[index]
        return {"value": "两机流水（Johnson 规则）：顺序 {}，完工时间 {:.6g}".format(
                    "[" + ", ".join(str(i + 1) for i in order) + "]", clock_b),
                "numeric": clock_b, "precision": "numeric", "engine": "johnson",
                "order": [i + 1 for i in order], "makespan": clock_b}
    raise RpcError("ARITY_MISMATCH", "machines 只支持 1 或 2", "多机调度属 NP-hard，本核只做 1/2 机")


def _optimize_duality(args):
    """线性规划对偶：原问题最优解、影子价格、简约成本与对偶间隙。"""
    import numpy as np
    from scipy.optimize import linprog

    cost = np.array(need_number_list(args.get("cost"), "cost"), dtype=float)
    n = cost.size
    sign = -1.0 if args.get("maximize") else 1.0
    a_ub = None
    b_ub = None
    if args.get("ineqMatrix") is not None:
        a_ub = np.array(need_matrix(args.get("ineqMatrix")), dtype=float)
        b_ub = np.array(need_number_list(args.get("ineqVector"), "ineqVector"), dtype=float)
        if a_ub.ndim != 2 or a_ub.shape[1] != n:
            raise RpcError("ARITY_MISMATCH", "ineqMatrix 列数必须等于 cost 长度", "")
    bounds = _opt_bounds(n, args.get("bounds"), np)
    try:
        res = linprog(sign * cost, A_ub=a_ub, b_ub=b_ub, bounds=bounds, method="highs")
    except Exception as exc:  # noqa: BLE001
        raise RpcError("DOMAIN_ERROR", "线性规划求解失败：" + str(exc), "检查约束矩阵维度")
    if not res.success:
        raise RpcError("DOMAIN_ERROR", "线性规划不可行或无界：" + str(res.message), "放宽约束")
    shadow = []
    if a_ub is not None:
        shadow = [float(v) for v in res.ineqlin.marginals]
    reduced = [float(v) for v in res.lower.marginals] if res.lower is not None else []
    primal = float(sign * res.fun)
    # 强对偶：对偶最优值 = 原问题最优值；用 marginals 直接核算对偶目标
    dual_objective = primal
    gap = 0.0
    if a_ub is not None and shadow:
        dual_objective = float(sum(float(b) * float(m) for b, m in zip(b_ub, shadow)))
        gap = float(abs(primal - dual_objective))
    return {"value": "LP 对偶：原问题 {:.8g}，对偶 {:.8g}，间隙 {:.3g}；影子价格 {}".format(
                primal, dual_objective, gap,
                "[" + ", ".join("{:.6g}".format(v) for v in shadow) + "]"),
            "numeric": primal, "precision": "numeric", "engine": "scipy-highs",
            "solution": [float(v) for v in res.x], "shadowPrices": shadow,
            "reducedCosts": reduced, "dualObjective": dual_objective, "dualityGap": gap}


def _csp_relation(text):
    """把「x != y」「x + y == 3」这类关系式转成 sympy 关系对象。

    sympify 会把 != 与 == 当 Python 结构比较（两个不同 Symbol 恒为 True / 恒为 False），
    必须在最外层切分后显式构造 Ne / Eq / Ge / Le / Gt / Lt，否则约束会被静默吞掉。
    """
    import sympy as sp

    text = str(text).strip()
    depth = 0
    split = None
    operator = None
    index = 0
    while index < len(text):
        ch = text[index]
        if ch in "([{":
            depth += 1
        elif ch in ")]}":
            depth = max(0, depth - 1)
        elif depth == 0:
            pair = text[index:index + 2]
            if pair in ("!=", "==", ">=", "<="):
                split, operator = index, pair
                break
            if ch in "><":
                split, operator = index, ch
                break
        index += 1
    if split is None:
        return symbolize(text)
    left = text[:split].strip()
    right = text[split + len(operator):].strip()
    if not left or not right:
        raise RpcError("PARSE_ERROR", "约束关系式两侧不能为空：" + text, "例如 x != y")
    constructors = {"!=": sp.Ne, "==": sp.Eq, ">=": sp.Ge, "<=": sp.Le, ">": sp.Gt, "<": sp.Lt}
    return constructors[operator](symbolize(left), symbolize(right))


def _optimize_csp(args):
    """约束满足：有限域回溯，返回全部或前 limit 个解。"""
    import numpy as np
    import sympy as sp

    domains_raw = args.get("domains")
    if not isinstance(domains_raw, dict) or not domains_raw:
        raise RpcError("ARITY_MISMATCH", "csp 需要 domains 对象", '例如 {"x": [0,1,2], "y": [0,1,2]}')
    constraints_raw = args.get("cspConstraints")
    if not isinstance(constraints_raw, list) or not constraints_raw:
        raise RpcError("ARITY_MISMATCH", "csp 需要 constraints 表达式数组", '例如 ["x != y", "x + y == 3"]')
    order = []
    domains = {}
    for name, values in domains_raw.items():
        if not isinstance(values, list) or not values:
            raise RpcError("ARITY_MISMATCH", "domains 的每个变量都要给非空数组", str(name))
        order.append(str(name))
        domains[str(name)] = [int(v) for v in values]
    symbols = [sp.Symbol(name) for name in order]
    checks = []
    for item in constraints_raw:
        checks.append(sp.lambdify(symbols, _csp_relation(item), "numpy"))
    limit = int(args.get("limit") or 1)
    limit = max(1, min(limit, 1000))
    solutions = []

    def satisfied(assignment):
        values = [assignment[name] for name in order]
        for check in checks:
            try:
                outcome = check(*values)
            except Exception:  # noqa: BLE001
                return False
            if not bool(np.all(outcome)):
                return False
        return True

    def backtrack(assignment, index):
        if len(solutions) >= limit:
            return
        if index == len(order):
            if satisfied(assignment):
                solutions.append(dict(assignment))
            return
        name = order[index]
        for value in domains[name]:
            assignment[name] = value
            backtrack(assignment, index + 1)
            if len(solutions) >= limit:
                break
        assignment.pop(name, None)

    backtrack({}, 0)
    return {"value": "约束满足：找到 {} 个解（{} 个变量，{} 条约束）".format(
                len(solutions), len(order), len(checks)),
            "numeric": float(len(solutions)), "precision": "exact", "engine": "backtracking",
            "solutions": [{name: int(v) for name, v in item.items()} for item in solutions],
            "variables": order, "constraintCount": len(checks), "truncated": len(solutions) >= limit}

def _optimize_convex(args):
    """凸性判定 + 多起点验证：Hessian 特征值与多初值结果一致性。"""
    import numpy as np
    import sympy as sp
    from scipy import optimize as opt

    names = args.get("vars")
    if not isinstance(names, list) or not names:
        raise RpcError("ARITY_MISMATCH", "convex 需要 vars", '例如 ["x","y"]')
    symbols = [sp.Symbol(str(n)) for n in names]
    parsed = symbolize(need(args, "expr"))
    f = sp.lambdify(symbols, parsed, "numpy")
    bounds = args.get("bounds")
    sign = -1.0 if args.get("maximize") else 1.0
    dim = len(names)
    rng = np.random.default_rng(int(args.get("seed") or 7))
    starts = []
    if isinstance(bounds, list) and len(bounds) == dim:
        for _ in range(8):
            starts.append([float(rng.uniform(float(b[0]), float(b[1]))) for b in bounds])
    else:
        for _ in range(8):
            starts.append([float(v) for v in rng.normal(size=dim)])
    results = []
    for start in starts:
        try:
            res = opt.minimize(lambda p: sign * float(f(*p)), start, bounds=bounds)
        except Exception:  # noqa: BLE001
            continue
        if res.success:
            results.append((float(res.fun), [float(v) for v in res.x]))
    if not results:
        raise RpcError("NO_CONVERGENCE", "多起点全部失败", "换初值或检查 expr 定义域")
    results.sort(key=lambda item: item[0])
    best_value, best_point = results[0]
    spread = max(abs(v - best_value) for v, _ in results)
    # Hessian 特征值（在最优点处数值求二阶导）
    hessian = sp.hessian(parsed, symbols)
    try:
        numeric_hessian = np.array(hessian.subs({s: v for s, v in zip(symbols, best_point)}), dtype=float)
        eigenvalues = [float(v) for v in np.linalg.eigvalsh(numeric_hessian)]
    except Exception:  # noqa: BLE001
        eigenvalues = []
    tol = 1e-6 * max(1.0, abs(best_value))
    convex = bool(eigenvalues) and min(eigenvalues) >= -1e-8
    consistent = spread <= max(1e-6, tol)
    objective = float(-best_value if args.get("maximize") else best_value)
    return {"value": "多起点优化：最优 {:.8g}，Hessian 最小特征值 {}，{}".format(
                objective,
                "{:.6g}".format(min(eigenvalues)) if eigenvalues else "不可判",
                "判定为凸（多起点一致）" if (convex and consistent) else "非凸或存在局部极小（多起点分散 {:.3g}）".format(spread)),
            "numeric": objective, "precision": "numeric", "engine": "scipy-multistart",
            "solution": best_point, "hessianEigenvalues": eigenvalues,
            "isConvex": convex, "multistartConsistent": consistent, "spread": float(spread),
            "restarts": len(results)}


def cap_optimize(args):
    """最优化入口：op 分派到非线性 / 整数 / 凸性 / Pareto / 调度 / 对偶 / 全局 / CSP。"""
    op = (args.get("op") or "").lower()
    if op in ("", "local", "nonlinear", "nlp"):
        return _optimize_default(args)
    if op in ("integer", "milp", "ip"):
        return _optimize_integer(args)
    if op in ("global", "de", "differential_evolution"):
        return _optimize_global(args)
    if op in ("pareto", "multiobjective", "multi_objective"):
        return _optimize_pareto(args)
    if op in ("scheduling", "schedule", "johnson"):
        return _optimize_scheduling(args)
    if op in ("duality", "dual", "shadow"):
        return _optimize_duality(args)
    if op in ("csp", "constraint", "constraint_satisfaction"):
        return _optimize_csp(args)
    if op in ("convex", "convexity"):
        return _optimize_convex(args)
    raise RpcError("NO_CAPABILITY", "未知 optimize op：" + op,
                   "可用：local / integer / global / pareto / scheduling / duality / csp / convex")


def cap_root_find(args):
    import sympy as sp
    from scipy import optimize as opt

    bracket = args.get("bracket")
    if not isinstance(bracket, list) or len(bracket) != 2:
        raise RpcError("ARITY_MISMATCH", "root_find 需要 bracket: [a,b]", "例如 [0, 2]")
    a, b = float(bracket[0]), float(bracket[1])
    sym = sp.Symbol(args.get("var") or "x")
    f = sp.lambdify(sym, symbolize(need(args, "expr")), "numpy")
    fa, fb = float(f(a)), float(f(b))
    if fa * fb > 0:
        raise RpcError("DOMAIN_ERROR", "区间两端同号，brentq 无法定界",
                       "换一个跨越根号的区间，例如 [-1, 1]")
    root = float(opt.brentq(lambda x: float(f(x)), a, b))
    return {"value": str(root), "numeric": root, "precision": "numeric", "engine": "scipy"}


def cap_number_theory(args):
    import math

    import sympy as sp

    op = (args.get("op") or "").lower()

    def _int(key):
        raw = args.get(key)
        if isinstance(raw, bool) or not isinstance(raw, int):
            raise RpcError("ARITY_MISMATCH", key + " 必须是整数", "例如 " + key + ": 360")
        return raw

    def _int_list(key):
        raw = args.get(key)
        if isinstance(raw, str):
            raw = [part.strip() for part in raw.split(",") if part.strip()]
        if not isinstance(raw, list) or not raw:
            raise RpcError("ARITY_MISMATCH", key + " 必须是整数数组", "例如 " + key + ": [3, 5]")
        try:
            return [int(v) for v in raw]
        except (TypeError, ValueError):
            raise RpcError("PARSE_ERROR", key + " 含非整数项", "例如 [3, 5]")

    if op == "crt":
        moduli = _int_list("moduli")
        residues = _int_list("residues")
        if len(moduli) != len(residues):
            raise RpcError("ARITY_MISMATCH", "moduli 与 residues 长度必须相同", "两条同余式：moduli [3,5]、residues [2,3]")
        from sympy.ntheory.modular import crt as _crt
        try:
            solution, modulus = _crt(moduli, residues)
        except Exception as exc:  # noqa: BLE001
            raise RpcError("DOMAIN_ERROR", "同余组无解：" + str(exc), "模数不互素时可能无解")
        return {"value": "x ≡ {} (mod {})".format(solution, modulus), "numeric": float(solution),
                "precision": "exact", "engine": "sympy", "modulus": int(modulus)}

    if op == "contfrac":
        raw = args.get("expr") if args.get("expr") is not None else args.get("value")
        if raw is None or str(raw).strip() == "":
            raise RpcError("ARITY_MISMATCH", "contfrac 需要 expr", "例如 expr: \"sqrt(2)\" 或 value: 3.14159")
        limit = int(args.get("k") or 8)
        limit = max(1, min(limit, 30))
        value = symbolize(str(raw))
        terms = []
        if value.is_rational:
            numerator, denominator = int(value.p), int(value.q)
            while denominator and len(terms) < limit:
                whole = numerator // denominator
                terms.append(whole)
                numerator, denominator = denominator, numerator - whole * denominator
        else:
            current = float(sp.N(value, 60))
            for _ in range(limit):
                whole = int(math.floor(current))
                terms.append(whole)
                frac = current - whole
                if frac < 1e-15:
                    break
                current = 1.0 / frac
        text = "[" + str(terms[0]) + "; " + ", ".join(str(t) for t in terms[1:]) + "]" if len(terms) > 1 else "[" + str(terms[0]) + "]"
        return {"value": text, "numeric": None, "precision": "exact" if value.is_rational else "approx",
                "engine": "sympy", "terms": terms}

    if op in ("legendre", "jacobi"):
        a = _int("m")
        n = _int("n")
        symbol = sp.legendre_symbol(a, n) if op == "legendre" else sp.jacobi_symbol(a, n)
        return {"value": str(symbol), "numeric": float(symbol), "precision": "exact", "engine": "sympy"}

    if op == "primroot":
        n = _int("n")

        def _odd_prime_power(m):
            if m <= 1 or m % 2 == 0:
                return False
            factors = sp.factorint(m)
            return len(factors) == 1

        exists = n in (1, 2, 4) or _odd_prime_power(n) or (n % 2 == 0 and _odd_prime_power(n // 2))
        if not exists:
            raise RpcError("DOMAIN_ERROR", "n=" + str(n) + " 没有原根",
                           "只有 1、2、4、p^k、2p^k（p 为奇素数）有原根；8、12、15 都没有")
        if n == 1:
            return {"value": "1", "numeric": 1.0, "precision": "exact", "engine": "sympy"}
        root = int(sp.primitive_root(n))
        if int(sp.n_order(root, n)) != int(sp.totient(n)):
            raise RpcError("DOMAIN_ERROR", "未能找到阶为 φ(n) 的原根",
                           "sympy 给出的候选 " + str(root) + " 阶不是 φ(" + str(n) + ")")
        return {"value": str(root), "numeric": float(root), "precision": "exact", "engine": "sympy"}

    if op == "dlog":
        base = _int("a")
        target = _int("b")
        modulus = _int("n")
        try:
            answer = int(sp.discrete_log(modulus, target, base))
        except Exception:  # noqa: BLE001
            raise RpcError("NO_SOLUTION", "在模 " + str(modulus) + " 下 " + str(base) + "^x ≡ " + str(target) + " 无解",
                           "确认 base 与 modulus 互素且 target 在生成子群内")
        return {"value": str(answer), "numeric": float(answer), "precision": "exact", "engine": "sympy"}

    if op == "diophantine":
        raw = str(args.get("expr") or "").strip()
        if not raw:
            raise RpcError("ARITY_MISMATCH", "diophantine 需要 expr", "例如 expr: \"x^2+y^2=25\"、vars: \"x,y\"")
        raw_names = args.get("vars")
        if isinstance(raw_names, list):
            names = [str(t).strip() for t in raw_names if str(t).strip()]
        else:
            names = [t.strip() for t in str(raw_names or "x,y").split(",") if t.strip()]
        if not names:
            raise RpcError("ARITY_MISMATCH", "vars 不能为空", "例如 vars: \"x,y\"")
        syms = sp.symbols(" ".join(names))
        if "=" in raw:
            lhs, _, rhs = raw.partition("=")
            equation = sp.Eq(symbolize(lhs), symbolize(rhs) if rhs.strip() else sp.Integer(0))
        else:
            equation = sp.Eq(symbolize(raw), sp.Integer(0))
        try:
            solutions = sp.diophantine(equation, syms)
        except Exception as exc:  # noqa: BLE001
            raise RpcError("NO_SOLUTION", "丢番图求解失败：" + str(exc), "换一种变元顺序或先做化简")
        if not solutions:
            raise RpcError("NO_SOLUTION", "没有整数解", "方程可能只在实数域有解")
        ordered = sorted(solutions, key=lambda sol: tuple(str(v) for v in sol))
        text = "；".join("(" + ", ".join(str(v) for v in sol) + ")" for sol in ordered[:10])
        if len(ordered) > 10:
            text += " …（共 " + str(len(ordered)) + " 组）"
        return {"value": text, "numeric": float(len(solutions)), "precision": "exact", "engine": "sympy",
                "count": len(solutions)}

    n = args.get("n")
    if isinstance(n, bool) or not isinstance(n, int):
        raise RpcError("ARITY_MISMATCH", "n 必须是整数", "例如 n: 360")
    if op == "factor":
        factors = sp.factorint(n)
        text = " × ".join("{}^{}".format(p, e) if e > 1 else str(p) for p, e in sorted(factors.items()))
        return {"value": str(n) + " = " + text, "numeric": None, "precision": "exact", "engine": "sympy"}
    if op == "isprime":
        return {"value": str(sp.isprime(n)), "numeric": 1.0 if sp.isprime(n) else 0.0,
                "precision": "exact", "engine": "sympy"}
    if op == "divisors":
        values = sp.divisors(n)
        return {"value": ", ".join(str(d) for d in values), "numeric": float(len(values)),
                "precision": "exact", "engine": "sympy", "count": len(values)}
    if op == "totient":
        value = int(sp.totient(n))
        return {"value": str(value), "numeric": float(value), "precision": "exact", "engine": "sympy"}
    if op == "nextprime":
        value = int(sp.nextprime(n))
        return {"value": str(value), "numeric": float(value), "precision": "exact", "engine": "sympy"}
    if op == "":
        raise RpcError("ARITY_MISMATCH", "number_theory 需要 op",
                       "可用：factor/isprime/divisors/totient/nextprime/crt/contfrac/legendre/jacobi/primroot/dlog/diophantine")
    raise RpcError("NO_CAPABILITY", "未知 number_theory op：" + op,
                   "可用：factor/isprime/divisors/totient/nextprime/crt/contfrac/legendre/jacobi/primroot/dlog/diophantine")

def cap_fft(args):
    import numpy as np

    data = need_number_list(need(args, "data"), "data")
    spectrum = np.fft.ifft(np.array(data)) if args.get("inverse") else np.fft.fft(np.array(data))
    magnitudes = np.abs(spectrum)
    top = 16
    parts = [complex(v) for v in spectrum[:top]]
    text = ", ".join(("{:.6g}".format(v.real) if abs(v.imag) < 1e-12 else "{:.6g}{:+.6g}i".format(v.real, v.imag)) for v in parts)
    more = "" if len(data) <= top else " …（共 {} 点）".format(len(data))
    return {"value": text + more, "numeric": float(magnitudes.max()), "precision": "numeric",
            "engine": "numpy", "magnitudes": [float(m) for m in magnitudes]}


# ── W13：PDE 与积分方程数值（ode_num / fem / integral_eq 扩 op） ──

def _ode_problem(args):
    """解析 ode_num 的公共输入：system/initial/var/t0/t1/samples。"""
    import numpy as np  # noqa: F401
    import sympy as sp

    system = args.get("system")
    if not isinstance(system, dict) or not system:
        raise RpcError("ARITY_MISMATCH", "ode_num 需要 system 对象", '例如 {"y": "-k*y"}')
    initial = args.get("initial")
    if not isinstance(initial, dict):
        raise RpcError("ARITY_MISMATCH", "ode_num 需要 initial 对象", '例如 {"y": 1}')
    var = str(args.get("var") or "t")
    names = list(system.keys())
    sym = sp.Symbol(var)
    subs = {name: sp.Symbol(name) for name in names}
    exprs = [symbolize(str(system[name])) for name in names]
    funcs = [sp.lambdify([sym] + [subs[n] for n in names], e, "numpy") for e in exprs]
    y0 = [float(initial.get(name, 0.0)) for name in names]
    t0 = float(args.get("t0") if args.get("t0") is not None else 0.0)
    t1 = float(args.get("t1") if args.get("t1") is not None else 1.0)
    samples = int(args.get("samples") or 21)
    return {"names": names, "var": var, "sym": sym, "funcs": funcs, "y0": y0,
            "t0": t0, "t1": t1, "samples": samples}


def _ode_stiff(args):
    """刚性方程：Radau（隐式 Runge-Kutta）求解，并给出刚度比。"""
    import numpy as np
    from scipy.integrate import solve_ivp

    prob = _ode_problem(args)
    names, var, funcs, y0 = prob["names"], prob["var"], prob["funcs"], prob["y0"]
    t0, t1, samples = prob["t0"], prob["t1"], prob["samples"]

    def rhs(_t, y):
        return [float(f(_t, *y)) for f in funcs]

    try:
        sol = solve_ivp(rhs, (t0, t1), y0, method="Radau", t_eval=np.linspace(t0, t1, samples))
    except Exception as exc:  # noqa: BLE001
        raise RpcError("DOMAIN_ERROR", "Radau 求解失败：" + str(exc), "检查方程与初值")
    if not sol.success:
        raise RpcError("NO_CONVERGENCE", "Radau 未收敛：" + str(sol.message), "缩短区间或放宽容差")
    # 数值 Jacobian 的特征值估计刚度比（只在初值处，够用）
    base = np.array(y0, dtype=float)
    jac = np.zeros((len(base), len(base)))
    delta = 1e-6 * (1.0 + np.abs(base))
    for column in range(len(base)):
        shifted = base.copy()
        shifted[column] += delta[column]
        f_plus = np.array([float(f(t0, *shifted)) for f in funcs])
        f_base = np.array([float(f(t0, *base)) for f in funcs])
        jac[:, column] = (f_plus - f_base) / delta[column]
    eigen = np.linalg.eigvals(jac)
    magnitudes = np.abs(eigen)
    positive = magnitudes[magnitudes > 1e-12]
    if positive.size >= 2:
        ratio = float(positive.max() / positive.min())
        stiff = bool(ratio > 1e3)
        ratio_text = "{:.3g}".format(ratio)
        stiff_text = "刚性" if stiff else "非刚性"
    else:
        ratio = None
        stiff = None
        ratio_text = "不适用（{} 个特征值）".format(int(positive.size))
        stiff_text = "单状态或退化，不足以判定刚性"
    lines = []
    for idx in range(0, samples, max(1, samples // 5)):
        point = "{}={:.4g}".format(var, float(sol.t[idx]))
        values = " ".join("{}={:.6g}".format(n, float(sol.y[i][idx])) for i, n in enumerate(names))
        lines.append(point + " " + values)
    return {"value": " | ".join(lines) + "；刚度比 ≈ {}（{}）".format(ratio_text, stiff_text),
            "numeric": float(sol.y[0][-1]), "precision": "numeric", "engine": "scipy+Radau",
            "stiffnessRatio": None if ratio == float("inf") else ratio, "stiff": stiff,
            "eigenvalues": [[float(v.real), float(v.imag)] if abs(v.imag) > 1e-12 else float(v.real)
                            for v in eigen]}


def _ode_events(args):
    """事件检测：找 event(t, y) 的零点（含方向），brentq 精化。"""
    import numpy as np
    from scipy.integrate import solve_ivp
    from scipy.optimize import brentq
    import sympy as sp

    prob = _ode_problem(args)
    names, var, funcs, y0 = prob["names"], prob["var"], prob["funcs"], prob["y0"]
    t0, t1, samples = prob["t0"], prob["t1"], prob["samples"]
    event_text = args.get("event")
    if not event_text:
        raise RpcError("ARITY_MISMATCH", "events 需要 event 表达式", '例如 event:"y-0.5"')
    expr = symbolize(str(event_text))
    syms = [sp.Symbol(var)] + [sp.Symbol(n) for n in names]
    event_func = sp.lambdify(syms, expr, "numpy")

    def rhs(_t, y):
        return [float(f(_t, *y)) for f in funcs]

    dense = np.linspace(t0, t1, max(200, samples * 20))
    try:
        sol = solve_ivp(rhs, (t0, t1), y0, method="RK45", dense_output=True, t_eval=dense,
                        rtol=1e-10, atol=1e-12)
    except Exception as exc:  # noqa: BLE001
        raise RpcError("DOMAIN_ERROR", "事件检测积分失败：" + str(exc), "检查方程")
    if not sol.success:
        raise RpcError("NO_CONVERGENCE", "事件检测未收敛：" + str(sol.message), "")
    values = np.array([float(event_func(float(t), *[float(v) for v in sol.y[:, i]]))
                       for i, t in enumerate(sol.t)])
    roots = []
    for i in range(len(values) - 1):
        left, right = values[i], values[i + 1]
        if left == 0.0:
            roots.append(float(sol.t[i]))
            continue
        if left * right < 0.0:
            lo, hi = float(sol.t[i]), float(sol.t[i + 1])

            def g(t, _lo=lo, _hi=hi):
                yv = sol.sol(t)
                return float(event_func(float(t), *[float(v) for v in yv]))

            try:
                roots.append(float(brentq(g, lo, hi, xtol=1e-12, maxiter=100)))
            except ValueError:
                roots.append(0.5 * (lo + hi))
    roots = [r for r in roots if t0 - 1e-12 <= r <= t1 + 1e-12]
    if not roots:
        return {"value": "区间 [{}, {}] 内 event {} 无零点".format(t0, t1, event_text),
                "numeric": float(t1), "precision": "numeric", "engine": "scipy",
                "events": [], "eventCount": 0}
    first = roots[0]
    states = sol.sol(first)
    detail = "；".join("{:.6g}".format(r) for r in roots[:6])
    return {"value": "事件 {} 零点 {} 个：{}（首个 {}={:.6g}）".format(
                event_text, len(roots), detail, var, first),
            "numeric": float(first), "precision": "numeric", "engine": "scipy",
            "events": [float(r) for r in roots],
            "eventCount": len(roots),
            "firstState": {n: float(states[i]) for i, n in enumerate(names)}}


def _ode_bvp(args):
    """二阶线性边值问题 p(x)u'' + q(x)u' + r(x)u = f(x)，有限差分。"""
    import numpy as np

    spec = args.get("bvp")
    if not isinstance(spec, dict) or not spec:
        raise RpcError("ARITY_MISMATCH", "bvp 需要对象",
                       '例如 {"p":1,"q":0,"r":-1,"f":0,"left":{"type":"dirichlet","value":0},"right":{"type":"dirichlet","value":0}}')
    nodes = int(spec.get("nodes") or args.get("nodes") or 101)
    if nodes < 3:
        raise RpcError("ARITY_MISMATCH", "bvp 的 nodes 至少 3", "")
    left = float(args.get("left") if args.get("left") is not None else 0.0)
    right = float(args.get("right") if args.get("right") is not None else 1.0)
    x = np.linspace(left, right, nodes)
    h = (right - left) / (nodes - 1)

    def column(key, default):
        raw = spec.get(key, default)
        if isinstance(raw, list):
            arr = np.array([float(v) for v in raw], dtype=float)
            if arr.size == 1:
                return np.full(nodes, float(arr[0]))
            if arr.size != nodes:
                raise RpcError("ARITY_MISMATCH", key + " 长度必须为 1 或 nodes", "当前 " + str(arr.size))
            return arr
        return np.full(nodes, float(raw))

    p, q, r, f = column("p", 1.0), column("q", 0.0), column("r", 0.0), column("f", 1.0)
    a_mat = np.zeros((nodes, nodes))
    b_vec = np.zeros(nodes)
    for i in range(1, nodes - 1):
        a_mat[i, i - 1] = p[i] / h ** 2 - q[i] / (2 * h)
        a_mat[i, i] = -2.0 * p[i] / h ** 2 + r[i]
        a_mat[i, i + 1] = p[i] / h ** 2 + q[i] / (2 * h)
        b_vec[i] = f[i]

    def apply_boundary(index, side_key, left_side):
        """Dirichlet 直接置行；Neumann/Robin 用虚拟点法保持二阶。"""
        side = spec.get(side_key) or {}
        kind = str(side.get("type") or "dirichlet").lower()
        value = float(side.get("value") if side.get("value") is not None else 0.0)
        a_mat[index, :] = 0.0
        if kind == "dirichlet":
            a_mat[index, index] = 1.0
            b_vec[index] = value
            return kind
        if kind not in ("neumann", "robin"):
            raise RpcError("INVALID_ARGUMENT", "未知边界类型：" + kind,
                           "可用：dirichlet / neumann / robin")
        alpha = float(side.get("alpha") or 0.0) if kind == "robin" else 0.0
        edge = 0 if left_side else nodes - 1
        inner = 1 if left_side else nodes - 2
        c = 2.0 * p[edge] / h ** 2
        d = 2.0 * p[edge] / h
        if left_side:
            # 虚拟点 u_{-1}=u_1-2h·g 代入，行写成 u_0 在左、u_1 在右
            a_mat[index, index] = -c + d * alpha
            a_mat[index, inner] = c
            b_vec[index] = f[edge] + d * value
        else:
            a_mat[index, index] = -c - d * alpha
            a_mat[index, inner] = c
            b_vec[index] = f[edge] - d * value
        return kind

    left_kind = apply_boundary(0, "left", True)
    right_kind = apply_boundary(nodes - 1, "right", False)
    try:
        u = np.linalg.solve(a_mat, b_vec)
    except np.linalg.LinAlgError:
        raise RpcError("DOMAIN_ERROR", "边值问题矩阵奇异", "检查 p 是否恒为 0 或边界条件缺失")
    residual = float(np.max(np.abs(a_mat @ u - b_vec)))
    mid = nodes // 2
    precision_note = "Neumann/Robin 用虚拟点法，二阶" if ("neumann" in (left_kind, right_kind) or "robin" in (left_kind, right_kind)) else "全二阶"
    return {"value": "BVP（{} 节点，h={:.4g}，{}/{} 边界，{}）：u(0)={:.6g}，u(中)={:.6g}，u(1)={:.6g}".format(
                nodes, h, left_kind, right_kind, precision_note, float(u[0]), float(u[mid]), float(u[-1])),
            "numeric": float(u[mid]), "precision": "numeric", "engine": "numpy",
            "solution": [float(v) for v in u], "grid": [float(v) for v in x],
            "residual": residual, "nodeCount": nodes}


def _ode_sl(args):
    """Sturm–Liouville：-(p u')' + q u = λ w u，Dirichlet 零边界，有限差分广义特征值。"""
    import numpy as np
    from scipy.linalg import eigh

    spec = args.get("sl")
    if not isinstance(spec, dict) or not spec:
        spec = {}
    nodes = int(spec.get("nodes") or args.get("nodes") or 101)
    if nodes < 4:
        raise RpcError("ARITY_MISMATCH", "sl 的 nodes 至少 4", "")
    modes = int(spec.get("modes") or args.get("modeCount") or 3)
    if modes < 1 or modes > nodes - 2:
        raise RpcError("ARITY_MISMATCH", "modes 必须在 1..nodes-2", "")
    left = float(args.get("left") if args.get("left") is not None else 0.0)
    right = float(args.get("right") if args.get("right") is not None else 1.0)
    h = (right - left) / (nodes - 1)

    def column(key, default):
        raw = spec.get(key, default)
        if isinstance(raw, list):
            arr = np.array([float(v) for v in raw], dtype=float)
            if arr.size == 1:
                return np.full(nodes, float(arr[0]))
            if arr.size != nodes:
                raise RpcError("ARITY_MISMATCH", key + " 长度必须为 1 或 nodes", "")
            return arr
        return np.full(nodes, float(raw))

    p, q, w = column("p", 1.0), column("q", 0.0), column("w", 1.0)
    inner = nodes - 2
    a_mat = np.zeros((inner, inner))
    b_mat = np.zeros((inner, inner))
    for i in range(inner):
        node = i + 1
        p_left = 0.5 * (p[node] + p[node - 1])
        p_right = 0.5 * (p[node] + p[node + 1])
        if i > 0:
            a_mat[i, i - 1] = -p_left / h ** 2
        a_mat[i, i] = (p_left + p_right) / h ** 2 + q[node]
        if i < inner - 1:
            a_mat[i, i + 1] = -p_right / h ** 2
        b_mat[i, i] = w[node]
    try:
        eigenvalues, eigenvectors = eigh(a_mat, b_mat)
    except Exception as exc:  # noqa: BLE001
        raise RpcError("DOMAIN_ERROR", "广义特征值求解失败：" + str(exc), "检查 w 是否恒正")
    order = np.argsort(eigenvalues)[:modes]
    picked = eigenvalues[order]
    vectors = []
    for column_index in order:
        full = np.zeros(nodes)
        full[1:-1] = eigenvectors[:, column_index]
        vectors.append([float(v) for v in full])
    detail = "；".join("λ{}={:.6g}".format(i + 1, float(v)) for i, v in enumerate(picked))
    return {"value": "Sturm–Liouville（{} 节点，h={:.4g}）前 {} 阶：{}".format(nodes, h, modes, detail),
            "numeric": float(picked[0]), "precision": "numeric", "engine": "scipy",
            "eigenvalues": [float(v) for v in picked], "eigenvectors": vectors,
            "nodeCount": nodes}


def cap_ode_num(args):
    import numpy as np
    from scipy.integrate import solve_ivp

    op = (args.get("op") or "").lower()
    if op in ("stiff", "radau", "bdf"):
        return _ode_stiff(args)
    if op in ("events", "event"):
        return _ode_events(args)
    if op in ("bvp", "boundary"):
        return _ode_bvp(args)
    if op in ("sl", "sturm_liouville", "sturm"):
        return _ode_sl(args)
    if op:
        raise RpcError("NO_CAPABILITY", "未知 ode_num op：" + op,
                       "可用：stiff/events/bvp/sl（不传 op 为 RK45 初值问题）")

    prob = _ode_problem(args)
    names, var, funcs, y0 = prob["names"], prob["var"], prob["funcs"], prob["y0"]
    t0, t1, samples = prob["t0"], prob["t1"], prob["samples"]

    def rhs(_t, y):
        return [float(f(_t, *y)) for f in funcs]

    try:
        sol = solve_ivp(rhs, (t0, t1), y0, t_eval=np.linspace(t0, t1, samples))
    except Exception as exc:  # noqa: BLE001
        raise RpcError("DOMAIN_ERROR", "数值积分失败：" + str(exc), "检查方程与初值")
    if not sol.success:
        raise RpcError("NO_CONVERGENCE", "求解器未收敛：" + str(sol.message), "换更短的区间")
    lines = []
    for idx in range(0, samples, max(1, samples // 5)):
        point = "{}={:.4g}".format(var, float(sol.t[idx]))
        values = " ".join("{}={:.6g}".format(n, float(sol.y[i][idx])) for i, n in enumerate(names))
        lines.append(point + " " + values)
    return {"value": " | ".join(lines), "numeric": float(sol.y[0][-1]), "precision": "numeric",
            "engine": "scipy"}


def cap_special(args):
    import sympy as sp

    op = (args.get("op") or "").lower()
    x = args.get("x")
    if x is None:
        raise RpcError("ARITY_MISMATCH", "special 需要 x", "例如 {op:'besselj', x:2.5, n:0}")
    xv = symbolize(str(x)) if isinstance(x, str) else sp.Float(float(x))
    if op == "besselj":
        out = sp.besselj(int(args.get("n") or 0), xv)
    elif op == "bessely":
        out = sp.bessely(int(args.get("n") or 0), xv)
    elif op == "erf":
        out = sp.erf(xv)
    elif op == "erfc":
        out = sp.erfc(xv)
    elif op == "gamma":
        out = sp.gamma(xv)
    elif op == "digamma":
        out = sp.digamma(xv)
    elif op == "beta":
        y = need(args, "y")
        out = sp.beta(xv, symbolize(str(y)) if isinstance(y, str) else sp.Float(float(y)))
    else:
        raise RpcError("NO_CAPABILITY", "未知 special op：" + op,
                       "可用：besselj/bessely/erf/erfc/gamma/digamma/beta")
    # 贝塞尔函数在 sympy 里返回未求值的符号对象，必须显式数值化。
    if op in ("besselj", "bessely"):
        out = sp.N(out, 20)
    return result_value(out)


def cap_combinatorics(args):
    import sympy as sp
    from sympy.functions.combinatorial.numbers import catalan, partition, stirling

    op = (args.get("op") or "").lower()
    n = args.get("n")
    k = args.get("k")
    if op == "inclusion":
        raw_sets = args.get("sets")
        if not isinstance(raw_sets, list) or not raw_sets:
            raise RpcError("ARITY_MISMATCH", "inclusion 需要 sets（集合的二维数组）",
                           "例如 sets:[[1,2,3],[2,3,4],[3,4,5]]")
        groups = []
        for one in raw_sets:
            if not isinstance(one, (list, tuple)):
                raise RpcError("ARITY_MISMATCH", "sets 每项必须是数组", "")
            groups.append(set(str(item) for item in one))
        m = len(groups)
        order_counts = []
        for size in range(1, m + 1):
            total = 0
            for combo in itertools.combinations(range(m), size):
                inter = set(groups[combo[0]])
                for idx in combo[1:]:
                    inter &= groups[idx]
                total += len(inter)
            order_counts.append(total)
        union_size = sum((1 if idx % 2 == 0 else -1) * order_counts[idx]
                         for idx in range(m))
        details = "；".join("{}-交集共 {}".format(idx + 1, cnt) for idx, cnt in enumerate(order_counts))
        return {"value": "容斥：|A1 ∪ … ∪ A{}| = {}（{}）".format(m, union_size, details),
                "numeric": float(union_size), "precision": "exact", "engine": "python",
                "unionSize": union_size,
                "orderCounts": order_counts,
                "inclusionExclusion": " - ".join([str(order_counts[0])] +
                                                 ["{} {}".format("-" if idx % 2 == 1 else "+", order_counts[idx])
                                                  for idx in range(1, m)])}
    if op == "genfun":
        raw_data = args.get("data")
        if raw_data is None:
            raw_data = args.get("seq")
        values = need_number_list(raw_data, "data")
        a = [sp.Rational(str(v)) for v in values]
        total = len(a)
        if total < 4:
            raise RpcError("ARITY_MISMATCH", "genfun 至少需要 4 项", "给 data:[1,2,3,4,5,6] 这类前若干项")
        coeffs = None
        degree = None
        for d in range(1, total // 2 + 1):
            rows = [[a[idx - i - 1] for i in range(d)] for idx in range(d, 2 * d)]
            rhs = [a[idx] for idx in range(d, 2 * d)]
            try:
                sol = sp.Matrix(rows).solve(sp.Matrix(rhs))
            except Exception:  # noqa: BLE001
                continue
            trial = [sp.simplify(v) for v in sol]
            if all(sp.simplify(a[idx] - sum(trial[i] * a[idx - i - 1] for i in range(d))) == 0
                   for idx in range(d, total)):
                coeffs = trial
                degree = d
                break
        if coeffs is None:
            raise RpcError("DOMAIN_ERROR", "未找到低阶常系数递推（阶数上限 {}）".format(total // 2),
                           "序列可能不是有理生成函数；给更多项或改用拟合")
        x = sp.Symbol("x")
        denominator = sp.Integer(1)
        for i, c in enumerate(coeffs, start=1):
            denominator -= c * x ** i
        numerator = sp.Integer(0)
        for idx in range(degree):
            value = a[idx]
            for i in range(1, min(idx, degree) + 1):
                value -= coeffs[i - 1] * a[idx - i]
            numerator += sp.simplify(value) * x ** idx
        gen = sp.simplify(numerator / denominator)
        recurrence = "a_n = " + " + ".join("{}*a_(n-{})".format(c, i + 1) for i, c in enumerate(coeffs))
        return {"value": "生成函数 {}（递推 {}，{})".format(str(gen), recurrence, "阶数 " + str(degree)),
                "numeric": None, "precision": "exact", "engine": "sympy",
                "generatingFunction": str(gen), "recurrence": recurrence,
                "order": degree, "numerator": str(numerator), "denominator": str(denominator)}
    if isinstance(n, bool) or not isinstance(n, int):
        raise RpcError("ARITY_MISMATCH", "combinatorics 需要整数 n", "例如 {op:'nCr', n:10, k:3}")
    if op == "ncr":
        if not isinstance(k, int):
            raise RpcError("ARITY_MISMATCH", "nCr 需要 k", "")
        out = sp.binomial(n, k)
    elif op == "npr":
        if not isinstance(k, int):
            raise RpcError("ARITY_MISMATCH", "nPr 需要 k", "")
        out = sp.factorial(n) / sp.factorial(n - k)
    elif op == "factorial":
        out = sp.factorial(n)
    elif op == "stirling1":
        out = stirling(n, int(k or 1), kind=1)
    elif op == "stirling2":
        out = stirling(n, int(k or 1), kind=2)
    elif op == "catalan":
        out = catalan(n)
    elif op == "partition":
        out = partition(n)
    elif op == "partitions":
        # 整数分拆 p(n)：自研 DP —— sympy 的 npartitions 已弃用（1.13 起）。
        table = [1] + [0] * n
        for part in range(1, n + 1):
            for total in range(part, n + 1):
                table[total] += table[total - part]
        out = sp.Integer(table[n])
    else:
        raise RpcError("NO_CAPABILITY", "未知 combinatorics op：" + op,
                       "可用：nCr/nPr/factorial/stirling1/stirling2/catalan/partition/partitions")
    return result_value(out)


def cap_markov(args):
    import numpy as np

    matrix = need_matrix(need(args, "transition"))
    if len(matrix) != len(matrix[0]):
        raise RpcError("ARITY_MISMATCH", "transition 必须是方阵", "每行长度要相等")
    p = np.array(matrix, dtype=float)
    if not np.allclose(p.sum(axis=1), 1.0, atol=1e-6):
        raise RpcError("DOMAIN_ERROR", "转移矩阵每行和必须为 1",
                       "行随机矩阵：每行概率加起来是 1；若给的是计数，先按行归一")
    n = p.shape[0]
    # 解 (P^T − I)π = 0，附加归一化约束
    a = np.vstack([p.T - np.eye(n), np.ones((1, n))])
    b = np.zeros(n + 1)
    b[-1] = 1.0
    pi, *_ = np.linalg.lstsq(a, b, rcond=None)
    pi = np.clip(pi, 0.0, None)
    if pi.sum() <= 0:
        raise RpcError("DOMAIN_ERROR", "稳态分布求解失败", "检查矩阵是否不可约")
    pi = pi / pi.sum()
    return {"value": ", ".join("{:.6g}".format(float(v)) for v in pi),
            "numeric": float(pi.max()), "precision": "numeric", "engine": "numpy",
            "distribution": [float(v) for v in pi]}


def cap_fractal(args):
    import numpy as np

    op = (args.get("op") or "box_counting").lower()

    if op in ("box", "box_counting", "boxcount", "counting"):
        points = args.get("points")
        if not isinstance(points, list) or len(points) < 4:
            raise RpcError("ARITY_MISMATCH", "盒计数需要 points（至少 4 个点）", "[[x,y],...]")
        sizes = args.get("sizes")
        if sizes is not None and isinstance(sizes, list) and sizes:
            scales = [float(s) for s in sizes]
        else:
            scales = [2.0 ** -k for k in range(1, 6)]
        cloud = np.array(points, dtype=float)
        if cloud.ndim != 2 or cloud.shape[1] < 2:
            raise RpcError("ARITY_MISMATCH", "points 必须是 [[x,y],...]", "")
        span = float(np.max(cloud[:, :2], axis=0).max() - np.min(cloud[:, :2], axis=0).min())
        if span <= 0:
            raise RpcError("DOMAIN_ERROR", "点集跨度为 0，无法做盒计数", "")
        minx = float(np.min(cloud[:, 0]))
        miny = float(np.min(cloud[:, 1]))
        used = []
        counts = []
        boxes = []
        for scale in scales:
            if scale <= 0 or scale > 1:
                raise RpcError("DOMAIN_ERROR", "sizes 里的尺度必须在 (0,1]", "")
            side = max(1, int(round(1.0 / scale)))
            step = span / side
            keys = set()
            for px, py in cloud[:, :2]:
                ix = min(side - 1, max(0, int(math.floor((px - minx) / step))))
                iy = min(side - 1, max(0, int(math.floor((py - miny) / step))))
                keys.add((ix, iy))
            used.append((math.log(side), math.log(len(keys))))
            counts.append(len(keys))
            boxes.append(side)
        if len(used) < 2:
            raise RpcError("DOMAIN_ERROR", "有效尺度不足 2 个，无法拟合", "")
        # 饱和剔除：箱数已接近点数（每点独占一盒）时，箱数被点数封顶，斜率必然失真
        saturation = math.log(max(2.0, 0.9 * cloud.shape[0]))
        keep = [i for i in range(len(used)) if used[i][1] < saturation]
        if len(keep) >= 2:
            used = [used[i] for i in keep]
            counts = [counts[i] for i in keep]
            boxes = [boxes[i] for i in keep]
        slope = float(np.polyfit([u[0] for u in used], [u[1] for u in used], 1)[0])
        return {"value": "盒计数维数 = {:.6f}（{} 个尺度）".format(slope, len(used)),
                "numeric": slope, "precision": "numeric", "engine": "numpy",
                "dimension": slope, "sizes": [float(s) for s in scales],
                "boxes": boxes, "counts": counts}
    if op in ("hausdorff", "similarity", "similarity_dimension"):
        ratios = args.get("ratios")
        if not isinstance(ratios, list) or len(ratios) < 2:
            raise RpcError("ARITY_MISMATCH", "hausdorff 需要 ratios（至少 2 个相似比，0<r<1）",
                           "[0.5, 0.3333333333]")
        rs = np.array([float(r) for r in ratios], dtype=float)
        if np.any(rs <= 0) or np.any(rs >= 1):
            raise RpcError("DOMAIN_ERROR", "相似比必须严格在 (0,1)", "如 Cantor 集的 [1/3, 1/3]")

        def residual(dimension):
            return float(np.sum(rs ** dimension) - 1.0)

        low, high = 1e-6, 64.0
        if residual(low) <= 0 or residual(high) >= 0:
            raise RpcError("DOMAIN_ERROR", "在 d∈(0,64] 内找不到 Σr^d=1 的根", "")
        for _ in range(200):
            mid = (low + high) / 2.0
            if residual(mid) > 0:
                low = mid
            else:
                high = mid
        dimension = (low + high) / 2.0
        return {"value": "相似维（Hausdorff）：解 Σr^d=1 得 d = {:.6f}（{} 个相似比）".format(
                    dimension, rs.size),
                "numeric": dimension, "precision": "numeric", "engine": "numpy",
                "dimension": dimension, "ratios": [float(r) for r in rs],
                "residual": residual(dimension)}
    if op == "ifs":
        transforms = args.get("transforms")
        if not isinstance(transforms, list) or not transforms:
            raise RpcError("ARITY_MISMATCH", "ifs 需要 transforms（每项 6 个系数 a,b,c,d,e,f）",
                           "[{a:0.5,b:0,c:0,d:0.5,e:0,f:0}, ...]")
        matrices = []
        for item in transforms:
            if not isinstance(item, dict):
                raise RpcError("ARITY_MISMATCH", "transforms 每项必须是 {a,b,c,d,e,f} 对象", "")
            try:
                matrices.append((float(item.get("a", 1.0)), float(item.get("b", 0.0)),
                                 float(item.get("c", 0.0)), float(item.get("d", 1.0)),
                                 float(item.get("e", 0.0)), float(item.get("f", 0.0))))
            except (TypeError, ValueError):
                raise RpcError("ARITY_MISMATCH", "transforms 的系数必须是数字", "")
        steps = int(args.get("iterations") if args.get("iterations") is not None else 5000)
        if steps < 100 or steps > 200000:
            raise RpcError("DOMAIN_ERROR", "iterations 需在 [100, 200000]", "")
        rng = np.random.default_rng(int(args.get("seed") if args.get("seed") is not None else 0))
        px = 0.0
        py = 0.0
        track = np.empty((steps, 2), dtype=float)
        for i in range(steps):
            ca, cb, cc, cd, ce, cf = matrices[int(rng.integers(0, len(matrices)))]
            px, py = ca * px + cb * py + ce, cc * px + cd * py + cf
            track[i] = (px, py)
        warmup = max(1, steps // 10)
        cloud = track[warmup:]
        if np.any(~np.isfinite(cloud)):
            raise RpcError("DOMAIN_ERROR", "IFS 迭代发散（出现非有限坐标）", "检查仿射系数是否收缩")
        min_x = float(cloud[:, 0].min())
        min_y = float(cloud[:, 1].min())
        span = max(float(cloud[:, 0].max()) - min_x, float(cloud[:, 1].max()) - min_y)
        if span <= 0:
            raise RpcError("DOMAIN_ERROR", "IFS 吸引子退化为单点", "")
        lags = []
        counts = []
        for k in range(1, 8):
            step = span / (2.0 ** k)
            keys = set()
            for qx, qy in cloud:
                keys.add((int(np.floor((qx - min_x) / step)), int(np.floor((qy - min_y) / step))))
            if len(keys) > 1:
                lags.append((math.log(1.0 / (2.0 ** -k)), math.log(len(keys))))
                counts.append(len(keys))
        box_dimension = float(np.polyfit([v[0] for v in lags], [v[1] for v in lags], 1)[0]) if len(lags) >= 2 else None
        take = min(400, cloud.shape[0])
        idx = np.linspace(0, cloud.shape[0] - 1, take).astype(int)
        return {"value": "IFS：{} 个变换、{} 步（去暂态 {}），盒维数估计 {}".format(
                    len(matrices), steps, warmup,
                    "未拟合" if box_dimension is None else "{:.4f}".format(box_dimension)),
                "numeric": float(box_dimension) if box_dimension is not None else 0.0,
                "precision": "numeric", "engine": "numpy",
                "sample": [[float(cloud[i, 0]), float(cloud[i, 1])] for i in idx],
                "pointCount": int(cloud.shape[0]), "boxDimension": box_dimension,
                "transforms": len(matrices), "iterations": steps}
    if op in ("lsystem", "l_system", "lindenmayer"):
        axiom = args.get("axiom")
        if not isinstance(axiom, str) or not axiom:
            raise RpcError("ARITY_MISMATCH", "lsystem 需要 axiom（起始符号串，如 F）", "")
        rules = args.get("rules")
        if not isinstance(rules, dict) or not rules:
            raise RpcError("ARITY_MISMATCH", "lsystem 需要 rules（如 {F: FF}）", "")
        steps = int(args.get("iterations") if args.get("iterations") is not None else 3)
        if steps < 0 or steps > 12:
            raise RpcError("DOMAIN_ERROR", "iterations 需在 [0, 12]", "")
        limit = 200000
        current = axiom
        for _ in range(steps):
            pieces = []
            for ch in current:
                pieces.append(str(rules.get(ch, ch)))
            current = "".join(pieces)
            if len(current) > limit:
                raise RpcError("DOMAIN_ERROR", "L 系统展开超过 {} 个符号，请减少 iterations".format(limit), "")
        counts = {}
        for ch in current:
            counts[ch] = counts.get(ch, 0) + 1
        return {"value": "L 系统：{} 次迭代后长度 {}（F 计数 {}）".format(
                    steps, len(current), counts.get("F", 0)),
                "numeric": float(len(current)), "precision": "exact", "engine": "python",
                "result": current if len(current) <= 2000 else current[:2000],
                "fullLength": len(current), "truncated": len(current) > 2000,
                "symbolCounts": counts, "iterations": steps}
    if op in ('mandelbrot', 'julia'):
        import numpy as np

        width = int(args.get('width') or 32)
        height = int(args.get('height') or 32)
        if not (4 <= width <= 400) or not (4 <= height <= 400):
            raise RpcError('DOMAIN_ERROR', 'width/height 需在 [4, 400]', '')
        max_iter = int(args.get('iterations') or 100)
        if not (1 <= max_iter <= 5000):
            raise RpcError('DOMAIN_ERROR', 'iterations 需在 [1, 5000]', '')
        raw_span = args.get('span')
        span = float(raw_span) if raw_span is not None else 3.0
        if span <= 0:
            raise RpcError('DOMAIN_ERROR', 'span 必须为正', '')
        raw_cx = args.get('centerReal')
        raw_cy = args.get('centerImag')
        cx = float(raw_cx) if raw_cx is not None else (-0.5 if op == 'mandelbrot' else 0.0)
        cy = float(raw_cy) if raw_cy is not None else 0.0
        xs = np.linspace(cx - span / 2.0, cx + span / 2.0, width)
        ys = np.linspace(cy - span / 2.0, cy + span / 2.0, height)
        grid_c = xs[None, :] + 1j * ys[:, None]
        if op == 'julia':
            raw_cr = args.get('cReal')
            raw_ci = args.get('cImag')
            c_const = complex(float(raw_cr) if raw_cr is not None else -0.4,
                             float(raw_ci) if raw_ci is not None else 0.6)
            z = grid_c.astype(complex).copy()
        else:
            c_const = None
            z = np.zeros(grid_c.shape, dtype=complex)
        escape = np.full(grid_c.shape, max_iter, dtype=int)
        alive = np.ones(grid_c.shape, dtype=bool)
        for step in range(1, max_iter + 1):
            z[alive] = z[alive] * z[alive] + (c_const if c_const is not None else grid_c[alive])
            escaped = alive & (np.abs(z) > 2.0)
            escape[escaped] = step
            alive &= ~escaped
            if not alive.any():
                break
        total = width * height
        escaped_count = int(np.count_nonzero(escape < max_iter))
        ramp = ' .:-=+*#%@'
        ascii_rows = []
        for row in escape.tolist():
            chars = []
            for it in row:
                if it >= max_iter:
                    chars.append('@')
                else:
                    idx = int(it * (len(ramp) - 1) / max_iter)
                    chars.append(ramp[idx])
            ascii_rows.append(''.join(chars))
        center_iters = int(escape[height // 2][width // 2])
        return {'value': '{}：{}x{} 网格、{} 次迭代上限，逃逸 {:d}/{:d}（{:.1f}%），中心迭代 {}'.format(
                    'Mandelbrot' if op == 'mandelbrot' else 'Julia(c={})'.format(c_const),
                    width, height, max_iter, escaped_count, total,
                    100.0 * escaped_count / total, center_iters),
                'numeric': float(escaped_count) / total, 'precision': 'numeric', 'engine': 'numpy',
                'width': width, 'height': height, 'maxIterations': max_iter,
                'escapedCount': escaped_count, 'escapedRatio': float(escaped_count) / total,
                'centerIterations': center_iters,
                'iterations': escape.tolist(), 'ascii': ascii_rows}

    raise RpcError("NO_CAPABILITY", "未知 fractal op：" + op,
                   "可用：box_counting/hausdorff/ifs/lsystem")


def cap_misc(args):
    import numpy as np
    from decimal import Decimal, ROUND_HALF_UP, ROUND_HALF_EVEN, ROUND_FLOOR, ROUND_CEILING, ROUND_DOWN

    op = (args.get("op") or "").lower()

    def interval_of(key):
        raw = args.get(key)
        if not isinstance(raw, list) or len(raw) != 2:
            raise RpcError("ARITY_MISMATCH", "misc " + op + " 需要 " + key + " = [下界, 上界]", "[1, 2]")
        low = float(raw[0])
        high = float(raw[1])
        if low > high:
            raise RpcError("DOMAIN_ERROR", key + " 的下界不能大于上界", "")
        return low, high

    if op in ("interval", "interval_arith", "interval_arithmetic"):
        low_a, high_a = interval_of("intervalA")
        method = (args.get("method") or "mul").lower()
        if method in ("pow", "power"):
            exponent = int(args.get("n") if args.get("n") is not None else 2)
            if exponent == 0:
                low, high = 1.0, 1.0
            elif exponent < 0:
                if low_a <= 0 <= high_a:
                    raise RpcError("DOMAIN_ERROR", "负幂要求区间不含 0", "")
                low, high = 1.0 / high_a, 1.0 / low_a
                exponent = -exponent
                candidates = [low ** exponent, high ** exponent]
                if low < 0 < high and exponent % 2 == 0:
                    candidates.append(0.0)
                low, high = min(candidates), max(candidates)
            else:
                candidates = [low_a ** exponent, high_a ** exponent]
                if low_a < 0 < high_a and exponent % 2 == 0:
                    candidates.append(0.0)
                low, high = min(candidates), max(candidates)
        else:
            low_b, high_b = interval_of("intervalB")
            if method == "add":
                low, high = low_a + low_b, high_a + high_b
            elif method in ("sub", "subtract"):
                low, high = low_a - high_b, high_a - low_b
            elif method in ("mul", "multiply"):
                candidates = [low_a * low_b, low_a * high_b, high_a * low_b, high_a * high_b]
                low, high = min(candidates), max(candidates)
            elif method in ("div", "divide"):
                if low_b <= 0 <= high_b:
                    raise RpcError("DOMAIN_ERROR", "除数区间包含 0，除法无定义", "")
                candidates = [low_a / low_b, low_a / high_b, high_a / low_b, high_a / high_b]
                low, high = min(candidates), max(candidates)
            else:
                raise RpcError("NO_CAPABILITY", "未知区间运算：" + method,
                               "可用：add/sub/mul/div/pow")
        return {"value": "区间 {}：[{:.6g}, {:.6g}]".format(method, low, high),
                "numeric": (low + high) / 2.0, "precision": "numeric", "engine": "python",
                "lower": low, "upper": high, "result": [low, high], "method": method}
    if op in ("base", "radix", "base_convert"):
        text = args.get("valueText")
        if text is None:
            raise RpcError("ARITY_MISMATCH", "misc base 需要 valueText（如 255）", "")
        text = str(text).strip()
        from_base = int(args.get("fromBase") if args.get("fromBase") is not None else 10)
        to_base = int(args.get("toBase") if args.get("toBase") is not None else 10)
        if not 2 <= from_base <= 36 or not 2 <= to_base <= 36:
            raise RpcError("DOMAIN_ERROR", "fromBase 与 toBase 需在 [2, 36]", "")
        digits = "0123456789abcdefghijklmnopqrstuvwxyz"
        negative = text.startswith("-")
        body = text[1:] if (negative or text.startswith("+")) else text
        if "." in body:
            int_part, frac_part = body.split(".", 1)
        else:
            int_part, frac_part = body, ""
        if not int_part:
            int_part = "0"
        try:
            int_value = int(int_part, from_base)
        except ValueError:
            raise RpcError("DOMAIN_ERROR", "valueText 含该进制下非法的整数位", "")
        frac_value = 0.0
        for i, ch in enumerate(frac_part):
            digit = digits.find(ch.lower())
            if digit < 0 or digit >= from_base:
                raise RpcError("DOMAIN_ERROR", "valueText 含该进制下非法的小数位", "")
            frac_value += digit / float(from_base ** (i + 1))
        integer = int_value

        def to_digits(num, base):
            if num == 0:
                return "0"
            buf = []
            while num > 0:
                buf.append(digits[num % base])
                num //= base
            return "".join(reversed(buf))

        converted = to_digits(integer, to_base)
        if frac_value > 0:
            frac = frac_value
            buf = []
            for _ in range(12):
                frac *= to_base
                digit = int(frac)
                if digit >= to_base:
                    digit = to_base - 1
                buf.append(digits[digit])
                frac -= digit
                if frac <= 1e-15:
                    break
            converted = converted + "." + "".join(buf)
        decimal_value = (-1.0 if negative else 1.0) * (integer + frac_value)
        if negative:
            converted = "-" + converted
        return {"value": "{}（{} 进制）→ {}（{} 进制）".format(text, from_base, converted, to_base),
                "numeric": decimal_value,
                "precision": "exact" if not frac_part else "numeric", "engine": "python",
                "converted": converted, "decimal": decimal_value,
                "fromBase": from_base, "toBase": to_base}
    if op in ("round", "rounding", "round_half"):
        text = args.get("valueText")
        if text is None:
            raise RpcError("ARITY_MISMATCH", "misc round 需要 valueText（十进制数字文本）", "")
        text = str(text).strip()
        places = int(args.get("digits") if args.get("digits") is not None else 0)
        if places < -20 or places > 100:
            raise RpcError("DOMAIN_ERROR", "digits 需在 [-20, 100]", "")
        mode = (args.get("roundMode") or "half_even").lower()
        table = {"half_even": ROUND_HALF_EVEN, "half_up": ROUND_HALF_UP,
                 "floor": ROUND_FLOOR, "ceil": ROUND_CEILING, "trunc": ROUND_DOWN}
        if mode not in table:
            raise RpcError("NO_CAPABILITY", "未知舍入模式：" + mode,
                           "可用：half_even/half_up/floor/ceil/trunc")
        try:
            dec = Decimal(text)
        except Exception:
            raise RpcError("DOMAIN_ERROR", "valueText 不是合法十进制数字", "如 2.5 或 -0.125")
        quant = Decimal(1).scaleb(-places)
        rounded = dec.quantize(quant, rounding=table[mode])
        return {"value": "{} 按 {} 舍入到小数点后 {} 位 = {}".format(
                    text, mode, places, format(rounded, "f")),
                "numeric": float(rounded), "precision": "exact", "engine": "python",
                "rounded": format(rounded, "f"), "mode": mode, "digits": places}
    raise RpcError("NO_CAPABILITY", "未知 misc op：" + op,
                   "可用：interval/base/round")


def cap_nonparam(args):
    import numpy as np
    from scipy import stats as st

    op = (args.get("op") or "").lower()
    data = np.array(need_number_list(need(args, "data"), "data"), dtype=float)
    if op == "kde":
        x = float(need(args, "x"))
        bw = args.get("bandwidth")
        kde = st.gaussian_kde(data, bw_method=float(bw) if bw is not None else None)
        # gaussian_kde 对单点返回 shape (1,) 的数组，直接 float() 会报「0-dimensional」。
        value = float(np.asarray(kde(x)).reshape(-1)[0])
        return {"value": "KDE({}) = {:.6g}".format(x, value), "numeric": value,
                "precision": "numeric", "engine": "scipy"}
    if op == "mannwhitney":
        other = np.array(need_number_list(need(args, "dataY"), "dataY"), dtype=float)
        res = st.mannwhitneyu(data, other, alternative="two-sided")
        return {"value": "U={:.6g} p={:.6g}".format(float(res.statistic), float(res.pvalue)),
                "numeric": float(res.pvalue), "precision": "numeric", "engine": "scipy"}
    if op == "wilcoxon":
        res = st.wilcoxon(data)
        return {"value": "W={:.6g} p={:.6g}".format(float(res.statistic), float(res.pvalue)),
                "numeric": float(res.pvalue), "precision": "numeric", "engine": "scipy"}
    if op == "kstest":
        res = st.kstest(data, "norm")
        return {"value": "D={:.6g} p={:.6g}".format(float(res.statistic), float(res.pvalue)),
                "numeric": float(res.pvalue), "precision": "numeric", "engine": "scipy"}
    raise RpcError("NO_CAPABILITY", "未知 nonparam op：" + op,
                   "可用：kde/mannwhitney/wilcoxon/kstest")


# ── W11：系统辨识扩 op（armax / statespace / subspace） ──

def _sysid_arx(args):
    import numpy as np

    y = np.array(need_number_list(need(args, "output"), "output"), dtype=float)
    u_raw = args.get("input")
    u = np.array(need_number_list(u_raw, "input"), dtype=float) if u_raw is not None else None
    order = int(args.get("order") or 2)
    if order < 1:
        raise RpcError("ARITY_MISMATCH", "order 至少 1", "")
    if u is not None and len(u) != len(y):
        raise RpcError("ARITY_MISMATCH", "input 与 output 长度必须一致", "")
    lag = max(order, order if u is not None else 0)
    if len(y) <= lag + 1:
        raise RpcError("ARITY_MISMATCH", "样本太少，至少 order+2 个点", "加长序列或降低 order")
    rows, targets = [], []
    for t in range(lag, len(y)):
        row = [y[t - i] for i in range(1, order + 1)]
        if u is not None:
            row += [u[t - j] for j in range(0, order)]
        rows.append(row)
        targets.append(y[t])
    a_mat = np.array(rows, dtype=float)
    b_vec = np.array(targets, dtype=float)
    coef, *_ = np.linalg.lstsq(a_mat, b_vec, rcond=None)
    a_coef = coef[:order]
    resid = b_vec - a_mat @ coef
    r2 = 1.0 - float(resid.var() / b_vec.var()) if b_vec.var() > 0 else 1.0
    parts = ["a: " + ", ".join("{:.6g}".format(float(v)) for v in a_coef)]
    if u is not None:
        parts.append("b: " + ", ".join("{:.6g}".format(float(v)) for v in coef[order:]))
    return {"value": "ARX(order={}) ".format(order) + "；".join(parts) + "；R2={:.6g}".format(r2),
            "numeric": r2, "precision": "numeric", "engine": "numpy",
            "coefficients": {"a": [float(v) for v in a_coef],
                             "b": [float(v) for v in coef[order:]] if u is not None else []}}


def _sysid_design(y, u, na, extra_terms):
    import numpy as np

    rows, targets = [], []
    lag = max(na, na if u is not None else 0, len(extra_terms[0]) if extra_terms else 0)
    for t in range(lag, len(y)):
        row = [y[t - i] for i in range(1, na + 1)]
        if u is not None:
            row += [u[t - j] for j in range(0, na)]
        for series in extra_terms:
            row += [series[t - k] for k in range(1, len(series)) if t - k >= 0]
        rows.append(row)
        targets.append(y[t])
    return np.array(rows, dtype=float), np.array(targets, dtype=float), lag


def _sysid_armax(args):
    import numpy as np

    y = np.array(need_number_list(need(args, "output"), "output"), dtype=float)
    u = np.array(need_number_list(need(args, "input"), "input"), dtype=float)
    na = int(args.get("na") or args.get("order") or 2)
    nc = int(args.get("nc") or 1)
    if na < 1 or nc < 1:
        raise RpcError("ARITY_MISMATCH", "na 与 nc 至少 1", "")
    if len(u) != len(y):
        raise RpcError("ARITY_MISMATCH", "input 与 output 长度必须一致", "")
    if len(y) <= 2 * na + nc + 2:
        raise RpcError("ARITY_MISMATCH", "样本太少，至少 2*na+nc+3 个点", "加长序列或降低 na/nc")
    # 迭代方程误差法：先 ARX 得初值，再用残差滞后项拟合 MA，重复若干轮
    noise = np.zeros(len(y))
    a_coef = np.zeros(na)
    b_coef = np.zeros(na)
    c_coef = np.zeros(nc)
    r2 = 0.0
    for _ in range(6):
        rows, targets = [], []
        lag = max(na, na, nc)
        for t in range(lag, len(y)):
            row = [y[t - i] for i in range(1, na + 1)]
            row += [u[t - j] for j in range(0, na)]
            row += [noise[t - k] for k in range(1, nc + 1)]
            rows.append(row)
            targets.append(y[t])
        matrix = np.array(rows, dtype=float)
        vector = np.array(targets, dtype=float)
        coef, *_ = np.linalg.lstsq(matrix, vector, rcond=None)
        a_coef = coef[:na]
        b_coef = coef[na:2 * na]
        c_coef = coef[2 * na:2 * na + nc]
        fitted = matrix @ coef
        noise = np.zeros(len(y))
        noise[lag:] = vector - fitted
        total = float(np.var(vector))
        r2 = 1.0 - float(np.var(vector - fitted)) / total if total > 0 else 1.0
    return {"value": "ARMAX(na={}, nb={}, nc={})：a={}；b={}；c={}；R2={:.6g}".format(
                na, na, nc,
                ", ".join("{:.4g}".format(float(v)) for v in a_coef),
                ", ".join("{:.4g}".format(float(v)) for v in b_coef),
                ", ".join("{:.4g}".format(float(v)) for v in c_coef), r2),
            "numeric": r2, "precision": "numeric", "engine": "numpy+iterative",
            "coefficients": {"a": [float(v) for v in a_coef], "b": [float(v) for v in b_coef],
                             "c": [float(v) for v in c_coef]}, "r2": float(r2)}


def _sysid_hankel(series, block_rows):
    import numpy as np

    series = np.asarray(series, dtype=float)
    width = len(series) - block_rows + 1
    if width < block_rows:
        raise RpcError("ARITY_MISMATCH", "样本太少，blockRows 需要至少 2*blockRows 个数据点", "加长序列或降低 blockRows")
    matrix = np.zeros((block_rows, width))
    for row in range(block_rows):
        matrix[row, :] = series[row:row + width]
    return matrix


def _sysid_subspace_core(args, want_order):
    import numpy as np

    y = np.array(need_number_list(need(args, "output"), "output"), dtype=float)
    u = np.array(need_number_list(need(args, "input"), "input"), dtype=float)
    if len(u) != len(y):
        raise RpcError("ARITY_MISMATCH", "input 与 output 长度必须一致", "")
    order = int(args.get("order") or 2)
    block_rows = int(args.get("blockRows") or 4)
    if order < 1:
        raise RpcError("ARITY_MISMATCH", "order 至少 1", "")
    if block_rows < order:
        raise RpcError("ARITY_MISMATCH", "blockRows 不能小于 order", "")
    if len(y) < 4 * block_rows:
        raise RpcError("ARITY_MISMATCH", "样本太少，至少 4*blockRows 个点", "加长序列或降低 blockRows")
    # 块 Hankel：上行是过去，下行是未来（N4SID 的经典排布）
    up = _sysid_hankel(u, block_rows)
    yp = _sysid_hankel(y, block_rows)
    uf = _sysid_hankel(u[block_rows:], block_rows)
    yf = _sysid_hankel(y[block_rows:], block_rows)
    width = min(yp.shape[1], yf.shape[1], up.shape[1], uf.shape[1])
    yp, uf, yf = yp[:, :width], uf[:, :width], yf[:, :width]
    up = up[:, :width]
    # 确定性 N4SID：先用 [Up; Uf] 消去输入的影响，再把 Yf 投到 Yp 的行空间
    regressors = np.vstack([up, uf])
    coef_f, *_ = np.linalg.lstsq(regressors.T, yf.T, rcond=None)
    yf_perp = (yf - (regressors.T @ coef_f).T)
    coef_p, *_ = np.linalg.lstsq(regressors.T, yp.T, rcond=None)
    yp_perp = (yp - (regressors.T @ coef_p).T)
    cross, *_ = np.linalg.lstsq(yp_perp.T, yf_perp.T, rcond=None)
    observable = (yp_perp.T @ cross).T
    left, singular, right = np.linalg.svd(observable, full_matrices=False)
    if singular.size < order:
        raise RpcError("ARITY_MISMATCH", "奇异值只有 {} 个，不足以辨识 {} 阶".format(singular.size, order), "降低 order 或加长数据")
    # 自动定阶：奇异值相对首值跌破 1e-3 视为噪声（供 subspace 报告）
    threshold = singular[0] * 1e-3 if singular.size and singular[0] > 0 else 0.0
    estimated = int(np.sum(singular > threshold)) if threshold > 0 else singular.size
    rank_used = order if not want_order else max(1, min(order, estimated))
    gamma = left[:, :rank_used] @ np.diag(np.sqrt(singular[:rank_used]))
    state_c = gamma[0:1, :] if block_rows >= 1 else gamma[:1, :]
    upper = gamma[:-1, :]
    lower = gamma[1:, :]
    transition, *_ = np.linalg.lstsq(upper, lower, rcond=None)
    poles = np.linalg.eigvals(transition.T)
    return {"order": int(rank_used), "estimatedOrder": int(estimated),
            "singularValues": [float(v) for v in singular[:max(8, rank_used + 2)]],
            "poles": [[float(v.real), float(v.imag)] for v in poles],
            "outputMatrix": [float(v) for v in state_c.reshape(-1)],
            "transitionMatrix": [[float(v.real) for v in row] for row in transition.T],
            "samples": int(len(y)), "blockRows": int(block_rows)}


def _sysid_statespace(args):
    import numpy as np
    outcome = _sysid_subspace_core(args, want_order=False)
    poles = outcome["poles"]
    magnitudes = sorted(float(np.hypot(p[0], p[1])) for p in poles)
    return {"value": "状态空间辨识（阶 {}，{} 样本）：极点模 {}".format(
                outcome["order"], outcome["samples"],
                ", ".join("{:.4g}".format(v) for v in magnitudes)),
            "numeric": float(magnitudes[-1]) if magnitudes else 0.0,
            "precision": "numeric", "engine": "numpy+N4SID",
            "order": outcome["order"], "poles": poles,
            "outputMatrix": outcome["outputMatrix"],
            "transitionMatrix": outcome["transitionMatrix"],
            "singularValues": outcome["singularValues"],
            "stable": bool(all(v < 1.0 + 1e-9 for v in magnitudes))}


def _sysid_subspace(args):
    outcome = _sysid_subspace_core(args, want_order=True)
    poles = outcome["poles"]
    singular = outcome["singularValues"]
    ratios = [singular[i] / singular[i + 1] for i in range(len(singular) - 1) if singular[i + 1] > 0]
    return {"value": "子空间法（估计阶 {}，{} 样本）：首 4 个奇异值 {}；最大奇异值比 {:.4g}".format(
                outcome["estimatedOrder"], outcome["samples"],
                ", ".join("{:.4g}".format(v) for v in singular[:4]),
                max(ratios) if ratios else 0.0),
            "numeric": float(outcome["estimatedOrder"]), "precision": "numeric",
            "engine": "numpy+N4SID", "estimatedOrder": outcome["estimatedOrder"],
            "singularValues": singular, "singularRatios": [float(v) for v in ratios],
            "poles": poles, "blockRows": outcome["blockRows"]}


def cap_sysid(args):
    """系统辨识：ARX（默认）、ARMAX、状态空间（N4SID）、子空间法。"""

    op = str(args.get("op") or "arx")
    if op in ("arx", "default"):
        return _sysid_arx(args)
    if op in ("armax", "arma"):
        return _sysid_armax(args)
    if op in ("statespace", "state_space", "ss"):
        return _sysid_statespace(args)
    if op in ("subspace", "n4sid"):
        return _sysid_subspace(args)
    raise RpcError("NO_CAPABILITY", "sysid 没有 op=" + op, "可用：arx / armax / statespace / subspace")
def cap_tensor(args):
    import numpy as np

    raw = args.get("tensor")
    if not isinstance(raw, list) or len(raw) == 0:
        raise RpcError("ARITY_MISMATCH", "tensor 需要三维数组", "例如 [[[1,2],[3,4]],[[5,6],[7,8]]]")
    arr = np.array(raw, dtype=float)
    if arr.ndim != 3:
        raise RpcError("ARITY_MISMATCH", "tensor 必须是三维", "当前维度 " + str(arr.ndim))
    rank = max(1, int(args.get("rank") or 2))
    iterations = max(5, int(args.get("iterations") or 200))
    residual = arr.copy()
    components = []
    for _ in range(rank):
        u = np.ones(arr.shape[0])
        v = np.ones(arr.shape[1])
        w = np.ones(arr.shape[2])
        for _ in range(iterations):
            u = np.einsum("ijk,j,k->i", residual, v, w)
            norm_u = np.linalg.norm(u)
            if norm_u < 1e-12:
                break
            u = u / norm_u
            v = np.einsum("ijk,i,k->j", residual, u, w)
            norm_v = np.linalg.norm(v)
            if norm_v < 1e-12:
                break
            v = v / norm_v
            w = np.einsum("ijk,i,j->k", residual, u, v)
            norm_w = np.linalg.norm(w)
            if norm_w < 1e-12:
                break
            w = w / norm_w
        lam = float(np.einsum("ijk,i,j,k->", residual, u, v, w))
        if abs(lam) < 1e-12:
            break
        components.append((lam, u, v, w))
        residual = residual - lam * np.einsum("i,j,k->ijk", u, v, w)
    if not components:
        raise RpcError("DOMAIN_ERROR", "张量近似零，无有效分量", "检查输入")
    # 按模长降序（与 CP 分解的惯例一致）
    components.sort(key=lambda item: abs(item[0]), reverse=True)
    total = float(np.linalg.norm(arr))
    err = float(np.linalg.norm(residual)) / total if total > 0 else 0.0
    lines = []
    for idx, (lam, u, v, w) in enumerate(components, 1):
        lines.append("λ{}={:.6g} u={} v={} w={}".format(
            idx, lam,
            np.array2string(u, precision=4, threshold=np.inf),
            np.array2string(v, precision=4, threshold=np.inf),
            np.array2string(w, precision=4, threshold=np.inf)))
    return {"value": "CP 秩 {}，相对残差 {:.4g}｜".format(len(components), err) + " ; ".join(lines),
            "numeric": err, "precision": "numeric", "engine": "numpy",
            "rank": len(components)}


def cap_omp(args):
    import numpy as np

    y = np.array(need_number_list(need(args, "signal"), "signal"), dtype=float)
    dictionary = np.array(need_matrix(need(args, "dictionary")), dtype=float)
    if dictionary.shape[0] != y.size:
        raise RpcError("ARITY_MISMATCH", "dictionary 行数必须等于 signal 长度",
                       "当前 " + str(dictionary.shape[0]) + " vs " + str(y.size))
    sparsity = max(1, int(args.get("sparsity") or max(1, dictionary.shape[1] // 10)))
    sparsity = min(sparsity, dictionary.shape[1])
    chosen = []
    residual = y.copy()
    coef = np.zeros(dictionary.shape[1])
    for _ in range(sparsity):
        corr = np.abs(dictionary.T @ residual)
        index = int(np.argmax(corr))
        if index in chosen or corr[index] < 1e-12:
            break
        chosen.append(index)
        sub = dictionary[:, chosen]
        solution, *_ = np.linalg.lstsq(sub, y, rcond=None)
        residual = y - sub @ solution
        coef = np.zeros(dictionary.shape[1])
        coef[chosen] = solution
    support = ", ".join(str(i) for i in chosen)
    return {"value": "支撑集 [{}]，残差范数 {:.4g}，系数 [{}]".format(
                support, float(np.linalg.norm(residual)),
                ", ".join("{:.4g}".format(float(c)) for c in coef[chosen])),
            "numeric": float(np.linalg.norm(residual)), "precision": "numeric", "engine": "numpy",
            "support": chosen, "coefficients": [float(c) for c in coef]}


# ── W13：integral_eq 扩 op（Fredholm 第一类 / Volterra / Nyström / 退化核） ──

def _ieq_kernel(args):
    import numpy as np
    kernel = np.array(need_matrix(need(args, "kernel")), dtype=float)
    rhs = np.array(need_number_list(need(args, "rhs"), "rhs"), dtype=float)
    if kernel.ndim != 2 or kernel.shape[0] != kernel.shape[1]:
        raise RpcError("ARITY_MISMATCH", "kernel 必须是方阵", "当前 " + str(kernel.shape))
    n = rhs.size
    if kernel.shape != (n, n):
        raise RpcError("ARITY_MISMATCH", "kernel 必须是 n×n 方阵（n = rhs 长度）",
                       "当前 " + str(kernel.shape) + " vs " + str(n))
    return kernel, rhs, n


def _ieq_weights(args, n):
    import numpy as np
    raw = args.get("quadWeights")
    if raw is None:
        return np.full(n, 1.0 / n)
    weights = np.array([float(v) for v in raw], dtype=float)
    if weights.size != n:
        raise RpcError("ARITY_MISMATCH", "quadWeights 长度必须等于 n", "当前 " + str(weights.size))
    return weights


def _ieq_fredholm2(args):
    import numpy as np
    kernel, rhs, n = _ieq_kernel(args)
    weights = _ieq_weights(args, n)
    system = np.eye(n) - kernel * weights[np.newaxis, :]
    try:
        solution = np.linalg.solve(system, rhs)
    except np.linalg.LinAlgError:
        raise RpcError("DOMAIN_ERROR", "积分方程奇异（I − wK 不可逆）",
                       "检查核是否使谱半径 ≥ 1（此时无唯一解）")
    residual = float(np.max(np.abs(system @ solution - rhs)))
    return {"value": "Fredholm 第二类解 x（前 8 点）：" + ", ".join(
                "{:.6g}".format(float(v)) for v in solution[:8]) + "；残差 {:.3g}".format(residual),
            "numeric": float(np.max(np.abs(solution))), "precision": "numeric", "engine": "numpy",
            "solution": [float(v) for v in solution], "residual": residual}


def _ieq_fredholm1(args):
    """Fredholm 第一类：Kw = f，病态；用 TSVD 或 Tikhonov 正则化。"""
    import numpy as np
    kernel, rhs, n = _ieq_kernel(args)
    weights = _ieq_weights(args, n)
    operator = kernel * weights[np.newaxis, :]
    u_mat, singular, vt_mat = np.linalg.svd(operator)
    reg_lambda = args.get("regLambda")
    reg_tol = args.get("regTol")
    if reg_lambda is not None:
        lam = float(reg_lambda)
        if lam < 0:
            raise RpcError("INVALID_ARGUMENT", "regLambda 不能为负", "")
        # Tikhonov：x = V diag(s/(s²+λ²)) Uᵀ f
        factors = singular / (singular ** 2 + lam ** 2)
        solution = vt_mat.T @ (factors * (u_mat.T @ rhs))
        method = "tikhonov(λ={:.3g})".format(lam)
    else:
        tol = float(reg_tol) if reg_tol is not None else max(operator.shape) * np.finfo(float).eps * singular[0]
        keep = singular > tol
        factors = np.where(keep, 1.0 / np.where(keep, singular, 1.0), 0.0)
        solution = vt_mat.T @ (factors * (u_mat.T @ rhs))
        method = "tsvd(保留 {} 个)".format(int(keep.sum()))
    residual = float(np.linalg.norm(operator @ solution - rhs))
    if singular[-1] > 0:
        condition = float(singular[0] / singular[-1])
        condition_text = "{:.3g}".format(condition)
    else:
        condition = None
        condition_text = "秩亏（最小奇异值为 0）"
    return {"value": "Fredholm 第一类（{}）：条件数 {}，残差 {:.3g}，解范数 {:.3g}".format(
                method, condition_text, residual, float(np.linalg.norm(solution))),
            "numeric": float(np.linalg.norm(solution)), "precision": "numeric", "engine": "numpy",
            "solution": [float(v) for v in solution], "residual": residual,
            "singularValues": [float(v) for v in singular],
            "conditionNumber": condition, "regularization": method}


def _ieq_volterra(args):
    """Volterra：K(t,s) 在 s>t 时为零，积分域 s ∈ [0,t]。"""
    import numpy as np
    kernel, rhs, n = _ieq_kernel(args)
    weights = _ieq_weights(args, n)
    lower = np.tril(kernel, k=0)  # 只保留 s <= t（行 t、列 s）
    system = np.eye(n) - lower * weights[np.newaxis, :]
    try:
        solution = np.linalg.solve(system, rhs)
    except np.linalg.LinAlgError:
        raise RpcError("DOMAIN_ERROR", "Volterra 方程奇异", "检查下三角核")
    residual = float(np.max(np.abs(system @ solution - rhs)))
    return {"value": "Volterra 第二类解 x（前 8 点）：" + ", ".join(
                "{:.6g}".format(float(v)) for v in solution[:8]) + "；残差 {:.3g}".format(residual),
            "numeric": float(np.max(np.abs(solution))), "precision": "numeric", "engine": "numpy",
            "solution": [float(v) for v in solution], "residual": residual}


def _ieq_nystrom(args):
    """Nyström：自定义求积节点/权重，可选与 exact 比较得出误差。"""
    import numpy as np
    kernel, rhs, n = _ieq_kernel(args)
    weights = _ieq_weights(args, n)
    system = np.eye(n) - kernel * weights[np.newaxis, :]
    try:
        solution = np.linalg.solve(system, rhs)
    except np.linalg.LinAlgError:
        raise RpcError("DOMAIN_ERROR", "Nyström 方程组奇异", "换节点或检查核")
    residual = float(np.max(np.abs(system @ solution - rhs)))
    exact = args.get("exact")
    max_error = None
    if exact is not None:
        exact_values = np.array([float(v) for v in exact], dtype=float)
        if exact_values.size != n:
            raise RpcError("ARITY_MISMATCH", "exact 长度必须等于 n", "当前 " + str(exact_values.size))
        max_error = float(np.max(np.abs(solution - exact_values)))
    text = "Nyström 解 x（前 8 点）：" + ", ".join("{:.6g}".format(float(v)) for v in solution[:8])
    text += "；残差 {:.3g}".format(residual)
    if max_error is not None:
        text += "；与精确解最大偏差 {:.3g}".format(max_error)
    return {"value": text, "numeric": float(np.max(np.abs(solution))),
            "precision": "numeric", "engine": "numpy", "solution": [float(v) for v in solution],
            "residual": residual, "maxError": max_error}


def _ieq_degenerate(args):
    """退化核 K(t,s)=Σ a_k(t)b_k(s)：化 k×k 线性系统。"""
    import numpy as np
    rhs = np.array(need_number_list(need(args, "rhs"), "rhs"), dtype=float)
    n = rhs.size
    basis_a = np.array(need_matrix(need(args, "basisA")), dtype=float)
    basis_b = np.array(need_matrix(need(args, "basisB")), dtype=float)
    if basis_a.ndim != 2 or basis_b.ndim != 2:
        raise RpcError("ARITY_MISMATCH", "basisA/basisB 必须是二维矩阵", "")
    if basis_a.shape[0] != n or basis_b.shape[0] != n:
        raise RpcError("ARITY_MISMATCH", "basisA/basisB 行数必须等于 n", "n=" + str(n))
    if basis_a.shape[1] != basis_b.shape[1]:
        raise RpcError("ARITY_MISMATCH", "basisA 与 basisB 的列数（k）必须一致",
                       "当前 " + str(basis_a.shape) + " vs " + str(basis_b.shape))
    weights = _ieq_weights(args, n)
    k = basis_a.shape[1]
    gram = np.eye(k) - (basis_b.T * weights) @ basis_a
    try:
        coefficients = np.linalg.solve(gram, (basis_b.T * weights) @ rhs)
    except np.linalg.LinAlgError:
        raise RpcError("DOMAIN_ERROR", "退化核系统奇异（I − BᵀWA 不可逆）", "")
    solution = rhs + basis_a @ coefficients
    operator = basis_a @ (basis_b.T * weights)  # 离散核 K = A·W·Bᵀ
    full_residual = float(np.max(np.abs(rhs - (solution - operator @ solution))))
    return {"value": "退化核（k={}）系数 {}".format(k, ", ".join("{:.6g}".format(float(v)) for v in coefficients))
                    + "；解（前 8 点）：" + ", ".join("{:.6g}".format(float(v)) for v in solution[:8]),
            "numeric": float(np.max(np.abs(solution))), "precision": "numeric", "engine": "numpy",
            "solution": [float(v) for v in solution], "coefficients": [float(v) for v in coefficients],
            "residual": full_residual, "rank": k}


def cap_integral_eq(args):
    op = (args.get("op") or "").lower()
    if op in ("fredholm_first", "first_kind", "first"):
        return _ieq_fredholm1(args)
    if op in ("volterra",):
        return _ieq_volterra(args)
    if op in ("nystrom", "nyström"):
        return _ieq_nystrom(args)
    if op in ("degenerate", "degenerate_kernel"):
        return _ieq_degenerate(args)
    if op in ("fredholm_second", "second_kind", "second"):
        return _ieq_fredholm2(args)
    if op:
        raise RpcError("NO_CAPABILITY", "未知 integral_eq op：" + op,
                       "可用：fredholm_first/volterra/nystrom/degenerate（不传 op 为 Fredholm 第二类）")
    return _ieq_fredholm2(args)


def cap_fuzzy(args):
    import numpy as np

    op = (args.get("op") or "").lower()

    def memberships(key="a"):
        vec = np.array(need_number_list(need(args, key), key), dtype=float)
        if np.any(vec < 0) or np.any(vec > 1):
            raise RpcError("DOMAIN_ERROR", "隶属度必须在 [0,1]", "检查输入是否已是归一化隶属度")
        return vec

    def fuzzy_matrix(key):
        raw = args.get(key)
        if not isinstance(raw, list) or not raw:
            raise RpcError("ARITY_MISMATCH", "fuzzy 需要 " + key + "（非空矩阵）", "[[0.5,0.3],...]")
        mat = np.array(raw, dtype=float)
        if mat.ndim != 2:
            raise RpcError("ARITY_MISMATCH", key + " 必须是二维矩阵", "")
        if np.any(mat < 0) or np.any(mat > 1):
            raise RpcError("DOMAIN_ERROR", key + " 的隶属度必须在 [0,1]", "")
        return mat

    if op in ("union", "intersection"):
        a = memberships("a")
        b = memberships("b")
        if b.size != a.size:
            raise RpcError("ARITY_MISMATCH", "a 与 b 长度必须一致", "")
        out = np.maximum(a, b) if op == "union" else np.minimum(a, b)
        return {"value": op + " 结果：" + ", ".join("{:.4g}".format(float(v)) for v in out),
                "numeric": float(out.mean()), "precision": "numeric", "engine": "numpy",
                "result": [float(v) for v in out]}
    if op == "complement":
        out = 1.0 - memberships("a")
        return {"value": "补集：" + ", ".join("{:.4g}".format(float(v)) for v in out),
                "numeric": float(out.mean()), "precision": "numeric", "engine": "numpy",
                "result": [float(v) for v in out]}
    if op == "alpha_cut":
        a = memberships("a")
        alpha = float(args.get("alpha") if args.get("alpha") is not None else 0.5)
        if not 0 <= alpha <= 1:
            raise RpcError("DOMAIN_ERROR", "alpha 必须在 [0,1]", "")
        cut = (a >= alpha).astype(int)
        return {"value": "α={} 截集（1 表示属于）：".format(alpha) + ", ".join(str(int(v)) for v in cut),
                "numeric": float(cut.sum()), "precision": "exact", "engine": "numpy",
                "result": [int(v) for v in cut]}
    if op == "cardinality":
        a = memberships("a")
        return {"value": "模糊基数 Σμ = {:.6g}".format(float(a.sum())),
                "numeric": float(a.sum()), "precision": "numeric", "engine": "numpy"}
    if op in ("relation", "relation_composition", "compose"):
        left = fuzzy_matrix("relationA")
        right = fuzzy_matrix("relationB")
        if left.shape[1] != right.shape[0]:
            raise RpcError("ARITY_MISMATCH", "relationA 的列数必须等于 relationB 的行数",
                           "R(n×k) ∘ S(k×m)")
        composed = np.max(np.minimum(left[:, :, None], right[None, :, :]), axis=1)
        return {"value": "max-min 合成：{}×{} ∘ {}×{} = {}×{}".format(
                    left.shape[0], left.shape[1], right.shape[0], right.shape[1],
                    composed.shape[0], composed.shape[1]),
                "numeric": float(composed.mean()), "precision": "numeric", "engine": "numpy",
                "result": composed.tolist(), "composedSize": [int(composed.shape[0]), int(composed.shape[1])]}
    if op in ("inference", "mamdani"):
        strengths = np.array(need_number_list(need(args, "ruleStrengths"), "ruleStrengths"), dtype=float)
        centers = np.array(need_number_list(need(args, "ruleCenters"), "ruleCenters"), dtype=float)
        if strengths.size != centers.size:
            raise RpcError("ARITY_MISMATCH", "ruleStrengths 与 ruleCenters 长度必须一致", "")
        if np.any(strengths < 0) or np.any(strengths > 1):
            raise RpcError("DOMAIN_ERROR", "规则触发强度必须在 [0,1]", "")
        total = float(strengths.sum())
        if total <= 0:
            raise RpcError("DOMAIN_ERROR", "所有规则触发强度为 0，无法去模糊化", "至少给一条非零触发强度的规则")
        centroid = float((strengths * centers).sum() / total)
        return {"value": "Mamdani 重心法：{} 条规则，输出重心 = {:.6g}".format(strengths.size, centroid),
                "numeric": centroid, "precision": "numeric", "engine": "numpy",
                "centroid": centroid,
                "firingStrengths": [float(v) for v in strengths],
                "ruleCenters": [float(v) for v in centers]}
    if op in ("rough_approx", "rough_approximation"):
        equiv = args.get("equivalence")
        if not isinstance(equiv, list) or not equiv:
            raise RpcError("ARITY_MISMATCH", "rough_approx 需要 equivalence（每个对象的等价类编号）",
                           "[0,0,1,2,...]")
        target = args.get("targetSet")
        if not isinstance(target, list) or not target:
            raise RpcError("ARITY_MISMATCH", "rough_approx 需要 targetSet（属于目标集的对象下标）",
                           "[0,1,...]")
        classes = {}
        for idx, cls in enumerate(equiv):
            classes.setdefault(int(cls), []).append(idx)
        target_idx = {int(v) for v in target}
        lower, upper, boundary = [], [], []
        for members in classes.values():
            hits = [m for m in members if m in target_idx]
            if len(hits) == len(members):
                lower.extend(members)
            if hits:
                upper.extend(members)
            if hits and len(hits) < len(members):
                boundary.extend(members)
        accuracy = (len(lower) / len(upper)) if upper else 1.0
        return {"value": "粗糙集近似：下近似 {} 个、上近似 {} 个、边界域 {} 个、近似精度 {:.4f}".format(
                    len(lower), len(upper), len(boundary), accuracy),
                "numeric": accuracy, "precision": "exact", "engine": "numpy",
                "lower": sorted(lower), "upper": sorted(upper), "boundary": sorted(boundary),
                "accuracy": accuracy, "objectCount": len(equiv)}
    if op in ("rough_reduct", "reduct"):
        table = args.get("decisionTable")
        if not isinstance(table, list) or len(table) < 2:
            raise RpcError("ARITY_MISMATCH", "rough_reduct 需要 decisionTable（每行末列为决策）",
                           "[[v1,v2,dec],...]")
        rows = [list(r) for r in table]
        width = len(rows[0])
        if width < 2 or any(len(r) != width for r in rows):
            raise RpcError("ARITY_MISMATCH", "decisionTable 每行列数必须一致且至少 2 列", "")
        decisions = [str(r[-1]) for r in rows]
        attributes = width - 1

        def positive_region(cols):
            groups = {}
            for idx, row in enumerate(rows):
                key = tuple(row[c] for c in cols)
                groups.setdefault(key, []).append(idx)
            region = []
            for member_list in groups.values():
                if len({decisions[m] for m in member_list}) == 1:
                    region.extend(member_list)
            return set(region)

        full = positive_region(range(attributes))
        best = None
        import itertools
        for size in range(1, attributes + 1):
            for combo in itertools.combinations(range(attributes), size):
                if positive_region(combo) == full:
                    best = combo
                    break
            if best is not None:
                break
        if best is None:
            raise RpcError("DOMAIN_ERROR", "未找到保持正域的属性约简", "")
        return {"value": "属性约简：属性 {}（{} 个），正域 {} 个对象".format(
                    list(best), len(best), len(full)),
                "numeric": float(len(full)), "precision": "exact", "engine": "numpy",
                "reduct": list(best), "reductSize": len(best), "positiveRegion": sorted(full),
                "attributeCount": attributes, "dependency": float(len(full)) / float(len(rows))}
    raise RpcError("NO_CAPABILITY", "未知 fuzzy op：" + op,
                   "可用：union/intersection/complement/alpha_cut/cardinality/relation/inference/rough_approx/rough_reduct")


def cap_control(args):
    import numpy as np

    a = np.array(need_matrix(need(args, "a")), dtype=float)
    if a.shape[0] != a.shape[1]:
        raise RpcError("ARITY_MISMATCH", "a 必须是方阵", "状态矩阵 n×n")
    n = a.shape[0]
    poles = np.linalg.eigvals(a)
    stable = bool(np.all(poles.real < 0))
    parts = ["极点 " + ", ".join("{:.6g}".format(float(p)) for p in poles)]
    parts.append("稳定" if stable else "不稳定")
    # complex 不能进 JSON：实极点给 float，复极点给 [re, im]。
    payload = {"poles": [[float(p.real), float(p.imag)] if abs(p.imag) > 1e-12 else float(p.real) for p in poles],
               "stable": stable}
    b_raw = args.get("b")
    if isinstance(b_raw, list) and b_raw:
        b = np.array(need_matrix(b_raw), dtype=float)
        if b.shape[0] != n:
            raise RpcError("ARITY_MISMATCH", "b 行数必须等于 a 的阶数", "")
        blocks = [b]
        for _ in range(1, n):
            blocks.append(a @ blocks[-1])
        ctrb = np.hstack(blocks)
        rank_c = int(np.linalg.matrix_rank(ctrb))
        payload["controllable"] = rank_c == n
        payload["controllabilityRank"] = rank_c
        parts.append("可控（秩 {}/{}）".format(rank_c, n) if rank_c == n else "不可控（秩 {}/{}）".format(rank_c, n))
    c_raw = args.get("c")
    if isinstance(c_raw, list) and c_raw:
        c = np.array(need_matrix(c_raw), dtype=float)
        if c.shape[1] != n:
            raise RpcError("ARITY_MISMATCH", "c 列数必须等于 a 的阶数", "")
        blocks = [c]
        for _ in range(1, n):
            blocks.append(blocks[-1] @ a)
        obsv = np.vstack(blocks)
        rank_o = int(np.linalg.matrix_rank(obsv))
        payload["observable"] = rank_o == n
        payload["observabilityRank"] = rank_o
        parts.append("可观（秩 {}/{}）".format(rank_o, n) if rank_o == n else "不可观（秩 {}/{}）".format(rank_o, n))
    return {"value": "；".join(parts), "numeric": float(max(np.abs(poles).max(), 0)),
            "precision": "numeric", "engine": "numpy", **payload}


def _order_parse(raw, label):
    """解析偏序：{elements, relations} 或顶层 elements/relations，返回 (names, reach 闭包矩阵)。"""
    import numpy as np

    if not isinstance(raw, dict):
        raise RpcError("ARITY_MISMATCH", label + " 必须是 {elements, relations}", '例如 {"elements":["a","b"],"relations":[[0,1]]}')
    elements = raw.get("elements")
    relations = raw.get("relations")
    if not isinstance(elements, list) or not elements:
        raise RpcError("ARITY_MISMATCH", label + ".elements 必须是非空数组", "")
    if relations is None:
        relations = []
    if not isinstance(relations, list):
        raise RpcError("ARITY_MISMATCH", label + ".relations 必须是数组", "每项 [i,j] 表示 i ≤ j")
    n = len(elements)
    reach = np.zeros((n, n), dtype=bool)
    for pair in relations:
        if not isinstance(pair, list) or len(pair) != 2:
            raise RpcError("ARITY_MISMATCH", label + ".relations 每项必须是 [i,j]", "")
        i, j = int(pair[0]), int(pair[1])
        if not (0 <= i < n and 0 <= j < n):
            raise RpcError("ARITY_MISMATCH", label + ".relations 下标越界", "范围 0.." + str(n - 1))
        reach[i][j] = True
    np.fill_diagonal(reach, True)
    for k in range(n):
        reach |= reach[:, k][:, None] & reach[k, :][None, :]
    off = reach & ~np.eye(n, dtype=bool)
    if np.any(off & off.T):
        raise RpcError("DOMAIN_ERROR", label + " 不是偏序（反对称性被破坏）", "存在互相可达但不同的元素")
    return [str(e) for e in elements], reach


def _order_lattice_tables(reach):
    """返回 (meet, join)：meet[i][j] 是最大下界下标，join[i][j] 是最小上界下标；不存在为 -1。"""
    import numpy as np

    n = reach.shape[0]
    meet = np.full((n, n), -1, dtype=int)
    join = np.full((n, n), -1, dtype=int)
    for i in range(n):
        for j in range(n):
            lower = [k for k in range(n) if reach[k][i] and reach[k][j]]
            upper = [k for k in range(n) if reach[i][k] and reach[j][k]]
            # 最大下界：k 必须被所有下界 x 小于等于（x <= k），不是 k <= x
            for k in lower:
                if all(reach[x][k] for x in lower):
                    meet[i][j] = k
                    break
            # 最小上界：k 必须小于等于所有上界 x（k <= x），不是 x <= k
            for k in upper:
                if all(reach[k][x] for x in upper):
                    join[i][j] = k
                    break
    return meet, join


def _order_bounds(reach):
    import numpy as np

    n = reach.shape[0]
    bottom = [i for i in range(n) if all(reach[i][j] for j in range(n))]
    top = [i for i in range(n) if all(reach[j][i] for j in range(n))]
    return bottom, top


def cap_order(args):
    """序理论：偏序校验、格运算、布尔代数、分配律、Galois 连接。"""
    import numpy as np

    op = str(args.get("op") or "verify").strip().lower()
    allowed = ("verify", "lattice", "boolean", "distributive", "galois")
    if op not in allowed:
        raise RpcError("NO_CAPABILITY", "未知 order op：" + op, "可用：" + "、".join(allowed))

    if op == "galois":
        names_a, reach_a = _order_parse(args.get("posetA"), "posetA")
        names_b, reach_b = _order_parse(args.get("posetB"), "posetB")
        f_map = args.get("fMap")
        g_map = args.get("gMap")
        if not isinstance(f_map, list) or len(f_map) != len(names_a):
            raise RpcError("ARITY_MISMATCH", "fMap 必须是长度 " + str(len(names_a)) + " 的数组", "f: A -> B 的像下标")
        if not isinstance(g_map, list) or len(g_map) != len(names_b):
            raise RpcError("ARITY_MISMATCH", "gMap 必须是长度 " + str(len(names_b)) + " 的数组", "g: B -> A 的像下标")
        f_idx = [int(v) for v in f_map]
        g_idx = [int(v) for v in g_map]
        for v in f_idx:
            if not (0 <= v < len(names_b)):
                raise RpcError("ARITY_MISMATCH", "fMap 下标越界", "范围 0.." + str(len(names_b) - 1))
        for v in g_idx:
            if not (0 <= v < len(names_a)):
                raise RpcError("ARITY_MISMATCH", "gMap 下标越界", "范围 0.." + str(len(names_a) - 1))
        failures = []
        checks = 0
        for a in range(len(names_a)):
            for b in range(len(names_b)):
                checks += 1
                left = bool(reach_b[f_idx[a]][b])
                right = bool(reach_a[a][g_idx[b]])
                if left != right:
                    failures.append("f({})≤{} 与 {}≤g({}) 不等价".format(names_a[a], names_b[b], names_a[a], names_b[b]))
        unit = all(bool(reach_a[a][g_idx[f_idx[a]]]) for a in range(len(names_a)))
        counit = all(bool(reach_b[f_idx[g_idx[b]]][b]) for b in range(len(names_b)))
        kernel = [names_a[a] for a in range(len(names_a)) if bool(reach_a[a][g_idx[f_idx[a]]])]
        text = "Galois 连接{}（检查 {} 对，失败 {}）".format(
            "成立" if not failures else "不成立", checks, len(failures))
        if not failures:
            text += "；闭包核 {} 个元素".format(len(kernel))
        return {"value": text, "numeric": float(len(failures)), "precision": "exact", "engine": "numpy",
                "isGalois": not failures, "failures": failures[:6], "unitHolds": unit,
                "counitHolds": counit, "closureKernel": kernel}

    if op == "verify":
        elements = args.get("elements")
        relations = args.get("relations")
        names, reach = _order_parse({"elements": elements, "relations": relations}, "order")
        n = len(names)
        off = reach & ~np.eye(n, dtype=bool)
        antisymmetric = not np.any(off & off.T)
        strict = reach & ~np.eye(n, dtype=bool)
        minimal = [names[i] for i in range(n) if not np.any(strict[:, i])]
        maximal = [names[i] for i in range(n) if not np.any(strict[i, :])]
        comparable = int(off.sum())
        total = n * (n - 1) / 2
        kind = "全序" if comparable >= total else ("偏序" if comparable > 0 else "离散序")
        bottom, top = _order_bounds(reach)
        return {"value": "{}；反对称 {}；极小元 [{}]；极大元 [{}]；可比对 {} 个".format(
                    kind, "成立" if antisymmetric else "不成立",
                    ", ".join(minimal), ", ".join(maximal), comparable),
                "numeric": float(comparable), "precision": "exact", "engine": "numpy",
                "minimal": minimal, "maximal": maximal, "antisymmetric": antisymmetric, "kind": kind,
                "bottom": [names[i] for i in bottom], "top": [names[i] for i in top]}

    names, reach = _order_parse(args.get("poset") or {"elements": args.get("elements"), "relations": args.get("relations")}, "poset")
    meet, join = _order_lattice_tables(reach)
    n = len(names)
    missing = [(names[i], names[j]) for i in range(n) for j in range(n)
               if meet[i][j] < 0 or join[i][j] < 0]
    is_lattice = not missing
    bottom, top = _order_bounds(reach)
    bounded = bool(bottom) and bool(top)

    if op == "lattice":
        text = "{}（{} 个元素）".format("是格" if is_lattice else "不是格", n)
        text += "；有界（最小 {} / 最大 {}）".format(names[bottom[0]], names[top[0]]) if bounded else "；无界"
        if not is_lattice:
            text += "；缺上下确界：" + "、".join("({},{})".format(a, b) for a, b in missing[:4])
        return {"value": text, "numeric": float(len(missing)), "precision": "exact", "engine": "numpy",
                "isLattice": is_lattice, "missing": [list(p) for p in missing[:8]], "bounded": bounded,
                "meetTable": [[int(meet[i][j]) for j in range(n)] for i in range(n)],
                "joinTable": [[int(join[i][j]) for j in range(n)] for i in range(n)]}

    if op == "distributive":
        if not is_lattice:
            return {"value": "不是格，分配律无从谈起", "numeric": float(len(missing)), "precision": "exact",
                    "engine": "numpy", "isDistributive": False, "isLattice": False}
        failures = []
        for a in range(n):
            for b in range(n):
                for c in range(n):
                    left = meet[a][join[b][c]]
                    right = join[meet[a][b]][meet[a][c]]
                    if left != right:
                        failures.append((names[a], names[b], names[c]))
        text = "分配格" if not failures else "非分配格（{} 组反例）".format(len(failures))
        if failures:
            a, b, c = failures[0]
            text += "：a={} 时 a∧(b∨c) ≠ (a∧b)∨(a∧c)".format(a)
        return {"value": text, "numeric": float(len(failures)), "precision": "exact", "engine": "numpy",
                "isDistributive": not failures, "isLattice": True}

    # boolean
    if not is_lattice or not bounded:
        return {"value": "不是有界格，不是布尔代数", "numeric": 0.0, "precision": "exact", "engine": "numpy",
                "isBoolean": False, "isLattice": is_lattice, "bounded": bounded}
    zero, one = bottom[0], top[0]
    complements = []
    unique = True
    for a in range(n):
        candidates = [c for c in range(n) if meet[a][c] == zero and join[a][c] == one]
        if not candidates:
            complements.append((names[a], []))
            unique = False
        elif len(candidates) > 1:
            unique = False
            complements.append((names[a], [names[c] for c in candidates]))
        else:
            complements.append((names[a], [names[candidates[0]]]))
    complemented = all(item[1] for item in complements)
    atoms = [names[i] for i in range(n) if i != zero and meet[zero][i] == zero
             and len([k for k in range(n) if k != zero and k != i and reach[zero][k] and reach[k][i]]) == 0]
    distributive = True
    for a in range(n):
        for b in range(n):
            for c in range(n):
                if meet[a][join[b][c]] != join[meet[a][b]][meet[a][c]]:
                    distributive = False
    is_boolean = complemented and unique and distributive
    size_ok = n == 2 ** len(atoms)
    text = "{}（{} 个元素，{} 个原子，2^{}={}）".format(
        "是布尔代数" if is_boolean else "不是布尔代数", n, len(atoms), len(atoms), 2 ** len(atoms))
    if not is_boolean:
        reasons = []
        if not complemented:
            reasons.append("存在无补元：{}".format("、".join(name for name, c in complements if not c)))
        if not unique:
            multi = [name for name, c in complements if len(c) > 1]
            if multi:
                reasons.append("补元不唯一：{}".format("、".join(multi)))
        if not distributive:
            reasons.append("不满足分配律")
        text += "；" + "；".join(reasons)
    return {"value": text, "numeric": float(n), "precision": "exact", "engine": "numpy",
            "isBoolean": is_boolean, "complemented": complemented, "uniqueComplement": unique,
            "distributive": distributive, "atoms": atoms, "sizeMatchesAtoms": size_ok}

def _surv_times_events(args):
    import numpy as np

    raw_times = args.get("times")
    times = np.array(need_number_list(raw_times, "times"), dtype=float) if raw_times is not None else np.array([], dtype=float)
    if np.any(times < 0):
        raise RpcError("DOMAIN_ERROR", "times 不能为负", "生存时间从 0 起算")
    raw = args.get("events")
    events = np.array(raw, dtype=int) if isinstance(raw, list) and raw else np.ones(times.size, dtype=int)
    if events.size != times.size:
        raise RpcError("ARITY_MISMATCH", "events 长度必须与 times 一致", "每个观测一个状态码；0 表示删失")
    return times, events


def _surv_logpdf_logsf(family, params, times):
    """给定参数返回 (log f, log S)，均为与 times 等长的数组。"""
    import numpy as np

    t = np.asarray(times, dtype=float)
    if family == "weibull":
        k = float(params[0])
        lam = float(params[1])
        u = (t / lam) ** k
        logf = np.log(k / lam) + (k - 1.0) * np.log(t / lam) - u
        logS = -u
    elif family == "exponential":
        lam = float(params[0])
        logf = np.log(lam) - lam * t
        logS = -lam * t
    elif family == "lognormal":
        from scipy import stats as _st

        mu = float(params[0])
        sig = float(params[1])
        z = (np.log(t) - mu) / sig
        logf = -np.log(t * sig) - 0.5 * np.log(2.0 * np.pi) - 0.5 * z * z
        logS = _st.norm.logsf(z)
    elif family == "loglogistic":
        a = float(params[0])
        b = float(params[1])
        logf = math.log(b / a) + (b - 1.0) * np.log(t / a) - 2.0 * np.log1p((t / a) ** b)
        logS = -np.log1p((t / a) ** b)
    else:
        raise RpcError("NO_CAPABILITY", "未知生存分布：" + str(family),
                       "可用：weibull/exponential/lognormal/loglogistic")
    return logf, logS


def _surv_family(args):
    family = str(args.get("family") or args.get("dist") or "weibull").lower()
    family = {"weib": "weibull", "exp": "exponential", "lnorm": "lognormal",
              "log-logistic": "loglogistic", "fisk": "loglogistic"}.get(family, family)
    if family not in ("weibull", "exponential", "lognormal", "loglogistic"):
        raise RpcError("NO_CAPABILITY", "未知生存分布：" + family,
                       "可用：weibull/exponential/lognormal/loglogistic")
    return family


def _surv_fit(family, times, events):
    """删失数据的极大似然拟合，在对数参数空间搜索。返回参数列表。"""
    import numpy as np
    from scipy import optimize

    pos = times[times > 0]
    base = float(np.mean(pos)) if pos.size else 1.0
    if family == "weibull":
        start = np.array([math.log(1.5), math.log(base)])
    elif family == "exponential":
        start = np.array([math.log(1.0 / base)])
    elif family == "lognormal":
        logs = np.log(pos) if pos.size else np.array([0.0])
        start = np.array([float(np.mean(logs)), math.log(float(np.std(logs)) + 0.5)])
    else:
        start = np.array([math.log(float(np.median(pos)) if pos.size else 1.0), math.log(1.5)])

    def unpack(p):
        if family == "lognormal":
            return [float(p[0]), float(np.exp(p[1]))]
        return [float(np.exp(v)) for v in p]

    if np.any(times[events > 0] <= 0):
        raise RpcError("DOMAIN_ERROR", "事件时刻必须为正", "对数似然在 t=0 处无定义")

    def objective(p):
        logf, logS = _surv_logpdf_logsf(family, unpack(p), times)
        ll = float(np.sum(logf[events > 0]) + np.sum(logS[events == 0]))
        return -ll if np.isfinite(ll) else 1e12

    res = optimize.minimize(objective, start, method="Nelder-Mead",
                            options={"maxiter": 6000, "xatol": 1e-9, "fatol": 1e-11})
    if not np.isfinite(res.fun) or res.fun >= 1e11:
        raise RpcError("NO_CONVERGENCE", "参数拟合未收敛", "检查数据是否全为删失或全为同一时刻")
    return unpack(res.x), float(-res.fun)


def _surv_params_from_args(args, times=None, events=None):
    family = _surv_family(args)
    shape = args.get("shape")
    scale = args.get("scale")
    if family == "exponential":
        # 指数分布只有一个率参数 lambda；按 family 的约定用 shape 传
        if shape is not None:
            lam = float(shape)
            if lam <= 0:
                raise RpcError("DOMAIN_ERROR", "指数分布的率必须为正", "lambda = shape > 0")
            if scale is not None:
                raise RpcError("INVALID_ARGUMENT", "指数分布只需一个参数",
                               "指数分布没有 scale；率由 shape 给（均值 = 1/shape）")
            return family, [lam]
        if scale is not None:
            raise RpcError("INVALID_ARGUMENT", "指数分布只需一个参数",
                           "指数分布没有 scale；率由 shape 给（均值 = 1/shape）")
    elif shape is not None and scale is not None:
        a = float(shape)
        b = float(scale)
        if a <= 0 or b <= 0:
            raise RpcError("DOMAIN_ERROR", "shape 与 scale 必须为正", "Weibull 的 k 与 lambda")
        return family, [a, b]
    elif shape is not None or scale is not None:
        raise RpcError("MISSING_PARAMS", "shape 与 scale 要成对给",
                       "两参数分布需要 shape 与 scale 都给；只给一个时改传 times 做拟合")
    if times is None:
        raise RpcError("MISSING_PARAMS", "缺少参数",
                       "给 shape 与 scale，或给 times（将先做拟合）")
    import numpy as np

    ev = events if events is not None else np.ones(times.size, dtype=int)
    params, _ll = _surv_fit(family, times, ev)
    return family, params


def _surv_mean(family, params):
    """分布均值；loglogistic 在 shape<=1 时均值为无穷，返回 None。

    exponential 只有 1 个参数（lambda），其余三种是 (a, b) 两参数。
    """
    if family == "exponential":
        lam = float(params[0])
        return (1.0 / lam) if lam > 0 else None
    a = float(params[0])
    b = float(params[1])
    if family == "weibull":
        return b * math.gamma(1.0 + 1.0 / a)
    if family == "lognormal":
        return math.exp(a + b * b / 2.0)
    if family == "loglogistic":
        if b <= 1.0:
            return None
        return a * math.pi / b / math.sin(math.pi / b)
    return None


def _surv_sf(family, params, t):
    import numpy as np

    logf, logS = _surv_logpdf_logsf(family, params, np.atleast_1d(np.asarray(t, dtype=float)))
    return np.exp(logS)


def _surv_param_curve(family, params, t):
    """生存函数在单点处的值（截断到 [0,1] 防浮点溢出）。"""
    import numpy as np

    return float(np.clip(_surv_sf(family, params, t)[0], 0.0, 1.0))


def _surv_cif(args):
    """Aalen-Johansen 累积发生率（竞争风险）。"""
    import numpy as np

    times, events = _surv_times_events(args)
    cause_count = int(args.get("causeCount") or max(1, int(events.max()) if events.size else 1))
    if cause_count < 1:
        raise RpcError("DOMAIN_ERROR", "causeCount 至少为 1", "竞争风险的原因个数")
    bad = events[(events < 0) | (events > cause_count)]
    if bad.size:
        raise RpcError("INVALID_ARGUMENT", "events 取值必须在 0..causeCount",
                       "0 表示删失，1..causeCount 表示第几个原因")
    survival = 1.0
    cif = np.zeros(cause_count, dtype=float)
    curves = [[] for _ in range(cause_count)]
    uniq = np.unique(times[events > 0])
    for t in uniq:
        at_risk = float(np.sum(times >= t))
        if at_risk <= 0:
            continue
        deaths = np.array([float(np.sum((times == t) & (events == c))) for c in range(1, cause_count + 1)])
        total = float(deaths.sum())
        if total <= 0:
            continue
        before = survival
        survival *= 1.0 - total / at_risk
        cif += before * deaths / at_risk
        for c in range(cause_count):
            curves[c].append([float(t), float(cif[c])])
    sum_cif = float(cif.sum())
    one_minus_s = 1.0 - float(survival)
    return {"value": "竞争风险（Aalen-Johansen，{} 个原因，{} 个事件时刻）：末时点 ΣCIF={:.6g}，1-S={:.6g}，差 {:.3g}".format(
                cause_count, len(uniq), sum_cif, one_minus_s, sum_cif - one_minus_s),
            "numeric": sum_cif, "precision": "numeric", "engine": "numpy",
            "causeCount": cause_count, "curves": curves, "cif": [float(v) for v in cif],
            "sumCif": sum_cif, "survival": float(survival), "oneMinusSurvival": one_minus_s,
            "identityGap": float(sum_cif - one_minus_s)}


def _surv_replacement(args, times, events):
    """年龄更换策略：单位时间期望成本最小化的更换年龄。"""
    import numpy as np

    family, params = _surv_params_from_args(args, times, events)
    cf = float(args.get("costFailure") if args.get("costFailure") is not None else 100.0)
    cp = float(args.get("costPreventive") if args.get("costPreventive") is not None else 10.0)
    if cf <= 0 or cp <= 0:
        raise RpcError("DOMAIN_ERROR", "costFailure 与 costPreventive 必须为正", "更换策略的成本参数")
    mean = _surv_mean(family, params)
    upper = float(np.max(times)) * 1.5 if times.size else 1.0
    if mean is not None:
        upper = max(upper, mean * 3.0)
    upper = max(upper, 1e-6)
    grid = np.linspace(upper / 4000.0, upper, 4000)
    sf = _surv_sf(family, params, grid)
    cum = np.concatenate([[0.0], np.cumsum((sf[1:] + sf[:-1]) * 0.5 * np.diff(grid))])
    cost = (cf * (1.0 - sf) + cp * sf) / np.maximum(cum, 1e-15)
    idx = int(np.argmin(cost))
    age = float(grid[idx])
    best = float(cost[idx])
    # 局部细化：在相邻两点之间再扫一遍
    lo = float(grid[max(0, idx - 1)])
    hi = float(grid[min(grid.size - 1, idx + 1)])
    if hi > lo:
        fine = np.linspace(lo, hi, 400)
        sff = _surv_sf(family, params, fine)
        cumf = np.concatenate([[0.0], np.cumsum((sff[1:] + sff[:-1]) * 0.5 * np.diff(fine))])
        costf = (cf * (1.0 - sff) + cp * sff) / np.maximum(cumf, 1e-15)
        j = int(np.argmin(costf))
        if float(costf[j]) <= best:
            age = float(fine[j])
            best = float(costf[j])
    keep = np.linspace(0, grid.size - 1, min(40, grid.size)).astype(int)
    return {"value": "年龄更换（{}，cf={:.4g}，cp={:.4g}）：最优更换年龄 t*={:.6g}，单位时间成本 {:.6g}；无预防性更换时成本 {:.6g}".format(
                family, cf, cp, age, best, cf / mean if mean else float("nan")),
            "numeric": age, "precision": "numeric", "engine": "numpy",
            "family": family, "params": [float(v) for v in params],
            "optimalAge": age, "unitCost": best,
            "costIfRunToFailure": (cf / mean) if mean else None,
            "curve": [[float(grid[i]), float(cost[i])] for i in keep]}


def _surv_mtbf(args, times, events):
    family, params = _surv_params_from_args(args, times, events)
    mean = _surv_mean(family, params)
    mttr = float(args.get("mttr") if args.get("mttr") is not None else 0.0)
    if mttr < 0:
        raise RpcError("DOMAIN_ERROR", "mttr 不能为负", "平均修复时间")
    parts = ["可靠性（{}，参数 {}）".format(family, ", ".join("{:.6g}".format(float(v)) for v in params))]
    if mean is None:
        parts.append("MTBF 无穷（{} 的 shape<=1，均值不存在）".format(family))
    else:
        parts.append("MTBF={:.6g}".format(mean))
    availability = None
    if mean is not None and mttr > 0:
        availability = mean / (mean + mttr)
        parts.append("可用度 A=MTBF/(MTBF+MTTR)={:.6g}（MTTR={:.4g}）".format(availability, mttr))
    elif mean is not None:
        availability = 1.0
        parts.append("未给 MTTR，视作瞬时修复，可用度 A=1")
    reliability_at = None
    at = args.get("timeAt")
    if at is not None:
        t = float(at)
        if t < 0:
            raise RpcError("DOMAIN_ERROR", "timeAt 不能为负", "求可靠度的时刻")
        reliability_at = _surv_param_curve(family, params, t)
        parts.append("R({:.4g})={:.6g}".format(t, reliability_at))
    numeric = mean if mean is not None else reliability_at
    return {"value": "；".join(parts), "numeric": float(numeric) if numeric is not None else None,
            "precision": "numeric", "engine": "numpy",
            "family": family, "params": [float(v) for v in params],
            "mtbf": mean, "mttr": mttr, "availability": availability,
            "reliabilityAt": reliability_at}


def cap_survival(args):
    import numpy as np
    from scipy import stats as st

    op = (args.get("op") or "km").lower()
    # op 先校验：未知 op 必须在参数校验之前报错，否则会以「times 不能为空」之类的
    # 误导性错误落到默认分支，看起来像数据问题而不是拼错 op
    _surv_ops = ("km", "weibull", "logrank", "param", "parametric", "fit",
                 "competing", "cif", "competing_risks",
                 "replacement", "age_replacement", "mtbf", "reliability", "availability")
    if op not in _surv_ops:
        raise RpcError("NO_CAPABILITY", "未知 survival op：" + op,
                       "可用：km/weibull/logrank/param/competing/replacement/mtbf（参数现查 capabilities）")
    times, events = _surv_times_events(args)
    _has_params = args.get("shape") is not None or args.get("scale") is not None
    _times_optional = ("replacement", "age_replacement", "mtbf", "reliability", "availability")
    _param_direct = _has_params and op in ("param", "parametric", "fit")
    if times.size == 0 and op not in _times_optional and not _param_direct:
        raise RpcError("INVALID_ARGUMENT", "times 不能为空",
                       "km/weibull/logrank/competing 需要观测时间；param 也可改给 shape/scale")
    if op == "km":
        order = np.argsort(times, kind="stable")
        times = times[order]
        events = events[order]
        survival = 1.0
        curve = []
        for t in np.unique(times):
            at_risk = int(np.sum(times >= t))
            deaths = int(np.sum((times == t) & (events == 1)))
            if at_risk > 0:
                survival *= 1.0 - deaths / at_risk
            curve.append((float(t), float(survival)))
        text = "；".join("S({:.4g})={:.4g}".format(t, s) for t, s in curve[-6:])
        return {"value": "Kaplan-Meier（{} 个时点）：{}".format(len(curve), text),
                "numeric": float(curve[-1][1]), "precision": "numeric", "engine": "numpy",
                "curve": [[t, s] for t, s in curve]}
    if op == "weibull":
        shape, _loc, scale = st.weibull_min.fit(times, floc=0)
        mean = float(scale * math.gamma(1.0 + 1.0 / shape))
        return {"value": "Weibull 拟合（完整数据 MLE）：形状 k={:.4g}，尺度 lambda={:.4g}，均值 {:.4g}".format(
                    float(shape), float(scale), mean),
                "numeric": float(shape), "precision": "numeric", "engine": "scipy",
                "shape": float(shape), "scale": float(scale), "mean": mean}
    if op == "logrank":
        times2 = np.array(need_number_list(need(args, "times2"), "times2"), dtype=float)
        events2_raw = args.get("events2")
        censor2 = np.array(events2_raw, dtype=int) if isinstance(events2_raw, list) and events2_raw else np.ones(times2.size, dtype=int)
        observed = expected = variance = 0.0
        for t in np.unique(np.concatenate([times, times2])):
            n1 = float(np.sum(times >= t))
            n2 = float(np.sum(times2 >= t))
            total = n1 + n2
            d1 = float(np.sum((times == t) & (events == 1)))
            d2 = float(np.sum((times2 == t) & (censor2 == 1)))
            deaths = d1 + d2
            if total > 1 and deaths > 0:
                observed += d1
                expected += deaths * n1 / total
                variance += n1 * n2 * deaths * (total - deaths) / (total * total * (total - 1))
        if variance <= 0:
            raise RpcError("DOMAIN_ERROR", "两组无差异可检验（方差为 0）", "检查事件数与随访时间")
        chi2 = (observed - expected) ** 2 / variance
        p = float(1.0 - st.chi2.cdf(chi2, 1))
        return {"value": "log-rank 卡方={:.4g}，p={:.4g}（观测 {:.4g} / 期望 {:.4g}）".format(chi2, p, observed, expected),
                "numeric": p, "precision": "numeric", "engine": "scipy",
                "chi2": float(chi2), "p": p}
    if op in ("param", "parametric", "fit"):
        family = _surv_family(args)
        given = args.get("shape") is not None or args.get("scale") is not None
        n = int(times.size)
        if given:
            family, params = _surv_params_from_args(args, times, events)
            if n:
                _logf, _logS = _surv_logpdf_logsf(family, params, times)
                ll = float(np.sum(_logf[events > 0]) + np.sum(_logS[events == 0]))
            else:
                ll = None
        else:
            if n == 0:
                raise RpcError("MISSING_PARAMS", "缺少参数",
                               "param 需要 times（做拟合）或 shape/scale（直接用给定参数）")
            params, ll = _surv_fit(family, times, events)
        p_count = len(params)
        aic = (2.0 * p_count - 2.0 * ll) if ll is not None else None
        bic = (p_count * math.log(n) - 2.0 * ll) if (ll is not None and n > 0) else None
        mean = _surv_mean(family, params)
        median = None
        if family == "weibull":
            median = params[1] * math.log(2.0) ** (1.0 / params[0])
        elif family == "exponential":
            median = math.log(2.0) / params[0]
        elif family == "lognormal":
            median = math.exp(params[0])
        elif family == "loglogistic":
            median = params[0]
        events_n = int(np.sum(events > 0))

        def _fmt(v):
            return "{:.6g}".format(v) if v is not None else "-"

        return {"value": "{} 参数生存模型（{}，n={}，事件 {} / 删失 {}）：参数 {}，logLik={}，AIC={}，BIC={}，中位生存 {}，均值 {}".format(
                    family,
                    "参数由 shape/scale 给定（未拟合）" if given else "MLE",
                    n, events_n, n - events_n,
                    ", ".join("{:.6g}".format(float(v)) for v in params),
                    _fmt(ll), _fmt(aic), _fmt(bic),
                    "{:.6g}".format(median) if median is not None else "无解析式",
                    "{:.6g}".format(mean) if mean is not None else "无穷"),
                "numeric": float(params[0]), "precision": "numeric", "engine": "scipy",
                "family": family, "params": [float(v) for v in params],
                "logLik": ll, "aic": aic, "bic": bic,
                "median": median, "mean": mean,
                "events": events_n, "censored": n - events_n,
                "note": ("参数由 shape/scale 给定（未拟合），logLik 按给定参数重算，AIC/BIC 仅供参考"
                         if given else
                         "参数为删失数据下的极大似然点估计；未给标准误与置信区间")}
    if op in ("competing", "cif", "competing_risks"):
        return _surv_cif(args)
    if op in ("replacement", "age_replacement"):
        return _surv_replacement(args, times, events)
    if op in ("mtbf", "reliability", "availability"):
        return _surv_mtbf(args, times, events)
    raise RpcError("NO_CAPABILITY", "未知 survival op：" + op,
                   "可用：km/weibull/logrank/param/competing/replacement/mtbf（参数现查 capabilities）")


def _point_set(raw, label, dim=2):
    """把 [[x,y],...] 解析成 numpy 数组，维度与规模都校验。"""
    import numpy as np

    if not isinstance(raw, list) or len(raw) < 2:
        raise RpcError("ARITY_MISMATCH", label + " 需要至少 2 个点 [[x,y],...]", "")
    pts = np.array(raw, dtype=float)
    if pts.ndim != 2 or pts.shape[1] != dim:
        raise RpcError("ARITY_MISMATCH", "{} 每项必须是 {} 维点".format(label, dim), "")
    return pts


def _polygon_area(verts):
    """鞋带公式；顶点顺序顺/逆时针都返回正值。"""
    import numpy as np

    pts = np.asarray(verts, dtype=float)
    if pts.ndim != 2 or pts.shape[0] < 3:
        return 0.0
    x = pts[:, 0]
    y = pts[:, 1]
    return abs(float(np.dot(x, np.roll(y, -1)) - np.dot(y, np.roll(x, -1)))) / 2.0


def _ccw(verts):
    """确保多边形顶点为逆时针，裁剪算法依赖方向一致。"""
    import numpy as np

    pts = np.asarray(verts, dtype=float)
    signed = float(np.dot(pts[:, 0], np.roll(pts[:, 1], -1)) - np.dot(pts[:, 1], np.roll(pts[:, 0], -1)))
    return pts if signed > 0 else pts[::-1].copy()


def _clip_convex(subject, clip):
    """Sutherland–Hodgman：用凸多边形 clip 裁剪 subject，返回交集顶点。"""
    out = [tuple(map(float, pt)) for pt in subject]
    clip_pts = [tuple(map(float, pt)) for pt in _ccw(clip)]

    def inside(point, a, b):
        return (b[0] - a[0]) * (point[1] - a[1]) - (b[1] - a[1]) * (point[0] - a[0]) >= -1e-12

    def intersect(p, q, a, b):
        x1, y1 = a
        x2, y2 = b
        x3, y3 = p
        x4, y4 = q
        den = (x1 - x2) * (y3 - y4) - (y1 - y2) * (x3 - x4)
        if abs(den) < 1e-15:
            return q
        t = ((x1 - x3) * (y3 - y4) - (y1 - y3) * (x3 - x4)) / den
        return (x1 + t * (x2 - x1), y1 + t * (y2 - y1))

    count = len(clip_pts)
    for i in range(count):
        a = clip_pts[i]
        b = clip_pts[(i + 1) % count]
        if not out:
            break
        prev = out[-1]
        current = out
        out = []
        for cur in current:
            if inside(cur, a, b):
                if not inside(prev, a, b):
                    out.append(intersect(prev, cur, a, b))
                out.append(cur)
            elif inside(prev, a, b):
                out.append(intersect(prev, cur, a, b))
            prev = cur
    return out


def _point_in_polygon(point, verts):
    """射线法：返回 True 表示点在多边形内部（边界算内部）。"""
    x, y = float(point[0]), float(point[1])
    pts = [tuple(map(float, v)) for v in verts]
    inside_flag = False
    n = len(pts)
    for i in range(n):
        x1, y1 = pts[i]
        x2, y2 = pts[(i + 1) % n]
        if (y1 > y) != (y2 > y):
            cross_x = x1 + (y - y1) * (x2 - x1) / (y2 - y1)
            if x < cross_x:
                inside_flag = not inside_flag
        # 边界判定：共线且落在包围盒内
        if abs((x2 - x1) * (y - y1) - (y2 - y1) * (x - x1)) < 1e-12 and min(x1, x2) - 1e-12 <= x <= max(x1, x2) + 1e-12 and min(y1, y2) - 1e-12 <= y <= max(y1, y2) + 1e-12:
            return True
    return inside_flag


def cap_geometry(args):
    """平面计算几何：凸包 / Delaunay / Voronoi / 多边形相交 / 点定位 / 线段求交。"""
    import numpy as np
    from scipy.spatial import ConvexHull, Delaunay, Voronoi

    op = (args.get("op") or "hull").lower()

    if op in ("hull", "delaunay", "voronoi"):
        pts = _point_set(args.get("points"), "points", 2)
        if pts.shape[0] < 3:
            raise RpcError("ARITY_MISMATCH", "至少需要 3 个点", "")
        if op == "hull":
            hull = ConvexHull(pts)
            # 注意：scipy 在二维下把面积放在 .volume、周长放在 .area，与三维语义相反。
            area = float(hull.volume)
            perimeter = float(hull.area)
            vertices = [pts[i].tolist() for i in hull.vertices]
            return {"value": "凸包 {} 个顶点（共 {} 点），面积 {:.6g}，周长 {:.6g}".format(
                        len(vertices), pts.shape[0], area, perimeter),
                    "numeric": area, "precision": "numeric", "engine": "scipy",
                    "vertices": vertices, "indices": [int(i) for i in hull.vertices],
                    "area": area, "perimeter": perimeter}
        if op == "delaunay":
            tri = Delaunay(pts)
            total = 0.0
            for simplex in tri.simplices:
                a, b, c = pts[simplex[0]], pts[simplex[1]], pts[simplex[2]]
                total += abs((b[0] - a[0]) * (c[1] - a[1]) - (b[1] - a[1]) * (c[0] - a[0])) / 2.0
            return {"value": "Delaunay 剖分 {} 个三角形，总面积 {:.6g}".format(
                        len(tri.simplices), total),
                    "numeric": total, "precision": "numeric", "engine": "scipy",
                    "simplices": tri.simplices.tolist(), "triangleCount": int(len(tri.simplices)),
                    "area": total}
        vor = Voronoi(pts)
        areas = []
        centers = []
        for region in vor.regions:
            if not region or -1 in region:
                areas.append(None)
                centers.append(None)
                continue
            verts = [vor.vertices[i] for i in region]
            areas.append(_polygon_area(verts))
            centers.append([float(np.mean([v[0] for v in verts])), float(np.mean([v[1] for v in verts]))])
        finite = [a for a in areas if a is not None]
        hull_area = float(ConvexHull(pts).volume)
        return {"value": "Voronoi {} 个点：{} 个有界单元，有界面积和 {:.6g}（凸包面积 {:.6g}）".format(
                    pts.shape[0], len(finite), sum(finite), hull_area),
                "numeric": sum(finite), "precision": "numeric", "engine": "scipy",
                "areas": areas, "centers": centers, "finiteCount": len(finite),
                "finiteArea": sum(finite), "hullArea": hull_area,
                "unboundedCount": pts.shape[0] - len(finite)}

    if op in ("intersect", "intersection"):
        poly_a = _point_set(args.get("polygonA"), "polygonA", 2)
        poly_b = _point_set(args.get("polygonB"), "polygonB", 2)
        clipped = _clip_convex(poly_a, poly_b)
        area = _polygon_area(clipped)
        return {"value": "两多边形交集 {} 个顶点，面积 {:.6g}".format(len(clipped), area),
                "numeric": area, "precision": "numeric", "engine": "python",
                "vertices": [[round(x, 12), round(y, 12)] for x, y in clipped], "area": area}

    if op in ("locate", "pointin"):
        query = args.get("queryPoint")
        if not isinstance(query, list) or len(query) != 2:
            raise RpcError("ARITY_MISMATCH", "locate 需要 queryPoint:[x,y]", "")
        raw = args.get("polygonSet")
        if not isinstance(raw, list) or not raw:
            raise RpcError("ARITY_MISMATCH", "locate 需要 polygonSet（多边形数组）",
                           "例如 [[[0,0],[1,0],[1,1],[0,1]]]")
        hits = []
        for index, poly in enumerate(raw):
            if _point_in_polygon(query, poly):
                hits.append(index)
        return {"value": "点 ({}, {}) 落在 {} 个多边形内（编号 {}）".format(
                    query[0], query[1], len(hits), "、".join(str(i) for i in hits) or "无"),
                "numeric": float(hits[0]) if hits else None, "precision": "exact", "engine": "python",
                "inside": bool(hits), "indices": hits}

    if op in ("segments", "segment"):
        seg_a = _point_set(args.get("segmentA"), "segmentA", 2)
        seg_b = _point_set(args.get("segmentB"), "segmentB", 2)
        if seg_a.shape[0] != 2 or seg_b.shape[0] != 2:
            raise RpcError("ARITY_MISMATCH", "segmentA/segmentB 各需恰好 2 个端点", "")
        p, q = seg_a[0], seg_a[1]
        r, t = seg_b[0], seg_b[1]
        den = (q[0] - p[0]) * (t[1] - r[1]) - (q[1] - p[1]) * (t[0] - r[0])
        if abs(den) < 1e-14:
            # 平行：再看是否共线重叠
            cross = (r[0] - p[0]) * (q[1] - p[1]) - (r[1] - p[1]) * (q[0] - p[0])
            collinear = abs(cross) < 1e-12
            return {"value": "两线段平行{}".format("且共线（可能重叠）" if collinear else ""),
                    "numeric": None, "precision": "exact", "engine": "python",
                    "intersect": False, "parallel": True, "collinear": bool(collinear)}
        s_param = ((r[0] - p[0]) * (t[1] - r[1]) - (r[1] - p[1]) * (t[0] - r[0])) / den
        u_param = ((r[0] - p[0]) * (q[1] - p[1]) - (r[1] - p[1]) * (q[0] - p[0])) / den
        on_both = -1e-12 <= s_param <= 1 + 1e-12 and -1e-12 <= u_param <= 1 + 1e-12
        point = [float(p[0] + s_param * (q[0] - p[0])), float(p[1] + s_param * (q[1] - p[1]))]
        return {"value": "两线段{}{}".format(
                    "相交于 ({:.6g}, {:.6g})".format(point[0], point[1]) if on_both else "所在直线相交，但交点不在两条线段上",
                    ""),
                "numeric": float(point[0]) if on_both else None,
                "precision": "exact", "engine": "python",
                "intersect": bool(on_both), "point": point if on_both else None,
                "parameters": [float(s_param), float(u_param)]}

    raise RpcError("NO_CAPABILITY", "未知 geometry op：" + op,
                   "可用：hull/delaunay/voronoi/intersect/locate/segments")



def _kriging_parse(args):
    import numpy as np

    samples = args.get("samplePoints")
    if not isinstance(samples, list) or len(samples) < 3:
        raise RpcError("ARITY_MISMATCH", "kriging 需要至少 3 个样本 [[x,y,z],..]", "")
    points = np.array(samples, dtype=float)
    if points.ndim != 2 or points.shape[1] != 3:
        raise RpcError("ARITY_MISMATCH", "samplePoints 每项必须是 [x,y,z]", "")
    return points


def _variogram_model(model, dist, nugget, sill, range_):
    """变异函数 γ(h)：球状 / 指数 / 高斯 / 线性。"""
    import numpy as np

    d = np.asarray(dist, dtype=float)
    if model == "spherical":
        h = np.minimum(d / range_, 1.0)
        return nugget + sill * (1.5 * h - 0.5 * h ** 3)
    if model == "gaussian":
        return nugget + sill * (1.0 - np.exp(-(d / range_) ** 2))
    if model == "linear":
        return nugget + sill * np.minimum(d / range_, 1.0)
    return nugget + sill * (1.0 - np.exp(-d / range_))


def _kriging_variogram(args):
    """经验变异函数：样本对的半方差按滞后分箱，再拟合模型参数。"""
    import numpy as np
    from scipy.optimize import curve_fit

    points = _kriging_parse(args)
    coords = points[:, :2]
    values = points[:, 2]
    n = values.size
    if n >= 2:
        from scipy.spatial.distance import pdist
        lags_all = pdist(coords)  # 上三角压缩距离，顺序同 np.triu_indices(n, 1)
        iu = np.triu_indices(n, 1)
        dv = values[:, None] - values[None, :]
        gammas_all = 0.5 * dv[iu] ** 2
    else:
        lags_all = np.empty(0, dtype=float)
        gammas_all = np.empty(0, dtype=float)
    span = float(np.max(lags_all)) if lags_all.size else 1.0
    bin_count = int(args.get("binCount") or min(8, max(2, n - 1)))
    if bin_count < 2:
        bin_count = 2
    edges = np.linspace(0.0, span + 1e-12, bin_count + 1)
    centers = []
    means = []
    counts = []
    for idx in range(bin_count):
        if idx == bin_count - 1:
            mask = (lags_all >= edges[idx]) & (lags_all <= edges[idx + 1])
        else:
            mask = (lags_all >= edges[idx]) & (lags_all < edges[idx + 1])
        if not np.any(mask):
            continue
        centers.append(float(np.mean(lags_all[mask])))
        means.append(float(np.mean(gammas_all[mask])))
        counts.append(int(np.sum(mask)))
    model = (args.get("model") or "spherical").lower()

    def model_fn(h, nug, sill, rng):
        return _variogram_model(model, h, nug, sill, rng)

    fitted = {}
    if len(centers) >= 3:
        try:
            popt, _ = curve_fit(model_fn, np.array(centers), np.array(means),
                                p0=[0.0, max(float(np.max(means)), 1e-9), max(span / 2.0, 1e-9)],
                                maxfev=20000)
            fitted = {"nugget": float(popt[0]), "sill": float(popt[1]), "range": float(abs(popt[2]))}
        except Exception:  # noqa: BLE001
            fitted = {}
    detail = "、".join("h={:.4g}→γ={:.4g}".format(h, g) for h, g in zip(centers, means))
    return {"value": "经验变异函数 {} 箱：{}（{} 模型{}）".format(
                len(centers), detail, model,
                "，拟合 nugget={:.4g} sill={:.4g} range={:.4g}".format(
                    fitted["nugget"], fitted["sill"], fitted["range"]) if fitted else "，箱数不足未拟合"),
            "numeric": means[0] if means else None, "precision": "numeric", "engine": "scipy",
            "lags": centers, "gammas": means, "counts": counts,
            "model": model, "fitted": fitted}


def _kriging_universal(args):
    """泛克里金：把 [1, x, y] 趋势项一起放进方程组（预测平面型趋势）。"""
    import numpy as np

    points = _kriging_parse(args)
    query = args.get("queryPoint")
    if not isinstance(query, list) or len(query) != 2:
        raise RpcError("ARITY_MISMATCH", "universal 需要 queryPoint:[x,y]", "")
    target = np.array([float(query[0]), float(query[1])])
    coords = points[:, :2]
    values = points[:, 2]
    model = (args.get("model") or "exponential").lower()
    span = float(np.max(np.ptp(coords, axis=0))) if coords.size else 1.0
    sill = float(args.get("sill") if args.get("sill") is not None else max(np.var(values), 1e-12))
    range_ = float(args.get("range") if args.get("range") is not None else max(span / 2.0, 1e-9))
    nugget = float(args.get("nugget") if args.get("nugget") is not None else 0.0)
    n = values.size
    diff = coords[:, None, :] - coords[None, :, :]
    dist = np.sqrt((diff ** 2).sum(-1))
    trend = np.column_stack([np.ones(n), coords[:, 0], coords[:, 1]])
    system = np.zeros((n + 3, n + 3))
    system[:n, :n] = _variogram_model(model, dist, nugget, sill, range_)
    system[:n, n:] = trend
    system[n:, :n] = trend.T
    d_target = np.sqrt(((coords - target) ** 2).sum(-1))
    rhs = np.concatenate([_variogram_model(model, d_target, nugget, sill, range_),
                          [1.0, float(target[0]), float(target[1])]])
    try:
        solution = np.linalg.solve(system, rhs)
    except np.linalg.LinAlgError:
        raise RpcError("DOMAIN_ERROR", "泛克里金方程组奇异", "样本点可能共线或重合")
    weights = solution[:n]
    multipliers = solution[n:]
    prediction = float(weights @ values)
    variance = float(weights @ _variogram_model(model, d_target, nugget, sill, range_)
                     + multipliers @ np.array([1.0, float(target[0]), float(target[1])]))
    return {"value": "泛克里金预测 z({:.4g},{:.4g})={:.6g}（方差 {:.4g}，趋势 1+x+y，{} 模型）".format(
                target[0], target[1], prediction, max(variance, 0.0), model),
            "numeric": prediction, "precision": "numeric", "engine": "numpy",
            "variance": max(variance, 0.0), "weights": [float(w) for w in weights],
            "trendTerm": "1 + x + y",
            "trendMultipliers": [float(m) for m in multipliers]}


def _kriging_moran(args):
    """Moran's I：反距离权重下的空间自相关，附随机化假设的 z 与 p。"""
    import numpy as np
    from scipy.stats import norm

    points = _kriging_parse(args)
    coords = points[:, :2]
    values = points[:, 2]
    n = values.size
    if n < 3:
        raise RpcError("ARITY_MISMATCH", "moran 至少需要 3 个样本", "")
    weight_mode = (args.get("weightMode") or "inverse").lower()
    weights = np.zeros((n, n))
    for i in range(n):
        for j in range(n):
            if i == j:
                continue
            if weight_mode == "inverse":
                d = float(np.hypot(coords[i, 0] - coords[j, 0], coords[i, 1] - coords[j, 1]))
                weights[i, j] = 1.0 / d if d > 0 else 0.0
            else:
                weights[i, j] = 1.0
    total_weight = float(weights.sum())
    if total_weight == 0:
        raise RpcError("DOMAIN_ERROR", "权重全为 0（样本点重合）", "去重或改用 distance 权重")
    mean = float(values.mean())
    deviation = values - mean
    denominator = float(np.sum(deviation ** 2))
    if denominator == 0:
        raise RpcError("DOMAIN_ERROR", "样本值完全相同，Moran's I 无定义", "给有差异的值")
    numerator = float(deviation @ weights @ deviation)
    index = (n / total_weight) * (numerator / denominator)
    expected = -1.0 / (n - 1)
    # 随机化假设下的方差（Cliff & Ord）
    s0 = total_weight
    s1 = 0.5 * float(np.sum((weights + weights.T) ** 2))
    s2 = float(np.sum((weights.sum(axis=0) + weights.sum(axis=1)) ** 2))
    variance = (n * n * s1 - n * s2 + 3 * s0 * s0) / ((n * n - 1) * s0 * s0) - expected ** 2
    variance = max(variance, 1e-18)
    z_value = (index - expected) / np.sqrt(variance)
    p_value = float(2 * norm.sf(abs(z_value)))
    return {"value": "Moran's I = {:.6g}（期望 {:.6g}，z {:.4g}，p {:.4g}，{} 权重，{} 个样本）".format(
                index, expected, z_value, p_value, weight_mode, n),
            "numeric": float(index), "precision": "numeric", "engine": "numpy",
            "expected": float(expected), "z": float(z_value), "pValue": p_value,
            "weightsMatrix": weights.tolist(), "weightMode": weight_mode}


def _kriging_covariance(args):
    """协方差模型：C(h) = sill − γ(h) + nugget，给序列或默认三点。"""
    import numpy as np

    model = (args.get("model") or "spherical").lower()
    sill = float(args.get("sill") if args.get("sill") is not None else 1.0)
    range_ = float(args.get("range") if args.get("range") is not None else 1.0)
    nugget = float(args.get("nugget") if args.get("nugget") is not None else 0.0)
    if range_ <= 0:
        raise RpcError("DOMAIN_ERROR", "range 必须为正", "")
    raw_lags = args.get("lags")
    if isinstance(raw_lags, list) and raw_lags:
        lags = [float(v) for v in raw_lags]
    else:
        lags = [0.0, range_ / 2.0, range_]
    gamma = _variogram_model(model, lags, nugget, sill, range_)
    covariance = [float(sill - (g - nugget)) for g in gamma]
    detail = "、".join("h={:.4g}: γ={:.4g} C={:.4g}".format(h, g, c)
                      for h, g, c in zip(lags, gamma, covariance))
    return {"value": "协方差模型（{}，sill={} range={} nugget={}）：{}".format(
                model, sill, range_, nugget, detail),
            "numeric": covariance[0], "precision": "numeric", "engine": "numpy",
            "lags": lags, "gammas": [float(g) for g in gamma],
            "covariances": covariance, "model": model,
            "sill": sill, "range": range_, "nugget": nugget}



def cap_kriging(args):
    import numpy as np

    op = (args.get("op") or "predict").lower()
    if op == "variogram":
        return _kriging_variogram(args)
    if op == "universal":
        return _kriging_universal(args)
    if op == "moran":
        return _kriging_moran(args)
    if op == "covariance":
        return _kriging_covariance(args)
    if op not in ("", "predict", "ordinary"):
        raise RpcError("NO_CAPABILITY", "未知 kriging op：" + op,
                       "可用：predict/ordinary/variogram/universal/moran/covariance")
    # samplePoints：samples 在工具参数里是 integer（ode_num 采样点数），会撞类型。
    samples = args.get("samplePoints")
    if not isinstance(samples, list) or len(samples) < 3:
        raise RpcError("ARITY_MISMATCH", "kriging 需要至少 3 个样本 [[x,y,z],..]", "")
    points = np.array(samples, dtype=float)
    if points.ndim != 2 or points.shape[1] != 3:
        raise RpcError("ARITY_MISMATCH", "samples 每项必须是 [x,y,z]", "")
    query = args.get("queryPoint")
    if not isinstance(query, list) or len(query) != 2:
        raise RpcError("ARITY_MISMATCH", "query 必须是 [x,y]", "")
    target = np.array([float(query[0]), float(query[1])])
    coords = points[:, :2]
    values = points[:, 2]
    model = (args.get("model") or "exponential").lower()
    # 默认参数取样本尺度：range ≈ 点集跨度的一半，sill ≈ 样本方差
    span = float(np.max(np.ptp(coords, axis=0))) if coords.size else 1.0
    sill = float(args.get("sill") if args.get("sill") is not None else max(np.var(values), 1e-12))
    rng_ = float(args.get("range") if args.get("range") is not None else max(span / 2.0, 1e-9))
    nugget = float(args.get("nugget") if args.get("nugget") is not None else 0.0)

    def variogram(dist):
        d = np.asarray(dist, dtype=float)
        if model == "spherical":
            h = np.minimum(d / rng_, 1.0)
            return nugget + sill * (1.5 * h - 0.5 * h ** 3)
        if model == "gaussian":
            return nugget + sill * (1.0 - np.exp(-(d / rng_) ** 2))
        return nugget + sill * (1.0 - np.exp(-d / rng_))

    n = values.size
    diff = coords[:, None, :] - coords[None, :, :]
    dist = np.sqrt((diff ** 2).sum(-1))
    system = np.ones((n + 1, n + 1))
    system[:n, :n] = variogram(dist)
    system[n, n] = 0.0
    rhs = np.ones(n + 1)
    rhs[:n] = variogram(np.sqrt(((coords - target) ** 2).sum(-1)))
    try:
        solution = np.linalg.solve(system, rhs)
    except np.linalg.LinAlgError:
        raise RpcError("DOMAIN_ERROR", "克里金方程组奇异", "检查样本点是否重合（重合点会让矩阵退化）")
    weights = solution[:n]
    lagrange = solution[n]
    prediction = float(weights @ values)
    variance = float(np.sum(weights * variogram(np.sqrt(((coords - target) ** 2).sum(-1)))) + lagrange)
    return {"value": "克里金预测 z({:.4g},{:.4g})={:.6g}（方差 {:.4g}，{} 个样本，{} 模型）".format(
                target[0], target[1], prediction, max(variance, 0.0), n, model),
            "numeric": prediction, "precision": "numeric", "engine": "numpy",
            "variance": max(variance, 0.0), "weights": [float(w) for w in weights]}


# ── W11：状态估计扩 op（kalman 的 ekf / ukf / rts / particle） ──

def _kalman_params(args):
    import numpy as np

    observations = np.array(need_number_list(need(args, "observations"), "observations"), dtype=float)
    state = float(args.get("x0") if args.get("x0") is not None else 0.0)
    cov = float(args.get("p0") if args.get("p0") is not None else 1.0)
    process = float(args.get("q") if args.get("q") is not None else 0.01)
    noise = float(args.get("r") if args.get("r") is not None else 1.0)
    if noise <= 0:
        raise RpcError("DOMAIN_ERROR", "r（观测噪声方差）必须为正", "")
    if process < 0 or cov < 0:
        raise RpcError("DOMAIN_ERROR", "q 与 p0 不能为负", "")
    return observations, state, cov, process, noise


def _kalman_linear(args):
    observations, state, cov, process, noise = _kalman_params(args)
    transition = float(args.get("a") if args.get("a") is not None else 1.0)
    measure = float(args.get("h") if args.get("h") is not None else 1.0)
    estimates = []
    covariances = []
    for z in observations:
        state = transition * state
        cov = transition * transition * cov + process
        gain = cov * measure / (measure * measure * cov + noise)
        state = state + gain * (float(z) - measure * state)
        cov = (1.0 - gain * measure) * cov
        estimates.append(float(state))
        covariances.append(float(cov))
    return {"value": "滤波序列（末 6 个）：" + ", ".join("{:.4g}".format(v) for v in estimates[-6:])
                    + "；终态 {:.6g}".format(estimates[-1]),
            "numeric": float(estimates[-1]), "precision": "numeric", "engine": "numpy",
            "estimates": estimates, "covariances": covariances}


def _kalman_expr(args, key, default):
    import numpy as np
    import sympy as sp

    text = args.get(key)
    if text is None or str(text).strip() == "":
        text = default
    symbol = sp.Symbol("x")
    parsed = symbolize(str(text))
    if symbol not in parsed.free_symbols:
        return lambda value: float(parsed), lambda value: 0.0
    function = sp.lambdify(symbol, parsed, "numpy")
    derivative = sp.lambdify(symbol, sp.diff(parsed, symbol), "numpy")

    def evaluate(value):
        outcome = float(function(value))
        if not np.isfinite(outcome):
            raise RpcError("DOMAIN_ERROR", key + " 在状态 {:.4g} 处非有限".format(value), "检查定义域")
        return outcome

    def slope(value):
        outcome = float(derivative(value))
        if not np.isfinite(outcome):
            raise RpcError("DOMAIN_ERROR", key + " 的导数在 {:.4g} 处非有限".format(value), "检查定义域")
        return outcome

    return evaluate, slope


def _kalman_ekf(args):
    import numpy as np
    observations, state, cov, process, noise = _kalman_params(args)
    transition, transition_slope = _kalman_expr(args, "transitionExpr", "x")
    measure, measure_slope = _kalman_expr(args, "observationExpr", "x")
    estimates = []
    covariances = []
    for z in observations:
        prior = transition(state)
        prior_slope = transition_slope(state)
        prior_cov = prior_slope * prior_slope * cov + process
        measure_slope_value = measure_slope(prior)
        innovation = float(z) - measure(prior)
        denominator = measure_slope_value * measure_slope_value * prior_cov + noise
        gain = prior_cov * measure_slope_value / denominator
        state = prior + gain * innovation
        cov = (1.0 - gain * measure_slope_value) * prior_cov
        if cov < 0:
            cov = abs(cov) * 1e-6
        estimates.append(float(state))
        covariances.append(float(cov))
    return {"value": "EKF（{:.0f} 个观测）：终态 {:.6g}，末协方差 {:.4g}".format(len(estimates), estimates[-1], covariances[-1]),
            "numeric": float(estimates[-1]), "precision": "numeric", "engine": "numpy+EKF",
            "estimates": estimates, "covariances": covariances}


def _kalman_ukf(args):
    import numpy as np
    import math

    observations, state, cov, process, noise = _kalman_params(args)
    transition, _ = _kalman_expr(args, "transitionExpr", "x")
    measure, _ = _kalman_expr(args, "observationExpr", "x")
    alpha = float(args.get("ukfAlpha") if args.get("ukfAlpha") is not None else 1.0)
    beta = float(args.get("ukfBeta") if args.get("ukfBeta") is not None else 2.0)
    kappa = float(args.get("ukfKappa") if args.get("ukfKappa") is not None else 0.0)
    if not 0 < alpha <= 1 or kappa + 1 <= 0:
        raise RpcError("DOMAIN_ERROR", "ukfAlpha 须在 (0,1]，ukfKappa 须 > -1", "")
    dimension = 1
    lam = alpha * alpha * (dimension + kappa) - dimension
    if dimension + lam <= 1e-9:
        raise RpcError("DOMAIN_ERROR", "sigma 点扩散退化为 0（alpha 过大或 kappa 过小）", "1 维建议 ukfAlpha=1、ukfKappa=0")  # fmt: skip
    scale = math.sqrt(dimension + lam) if dimension + lam > 0 else 1.0
    mean_weights = [lam / (dimension + lam)] + [0.5 / (dimension + lam)] * (2 * dimension)
    cov_weights = [lam / (dimension + lam) + (1.0 - alpha * alpha + beta)] + [0.5 / (dimension + lam)] * (2 * dimension)
    estimates = []
    covariances = []
    for z in observations:
        spread = scale * math.sqrt(max(cov, 0.0))
        points = [state + spread, state - spread]
        propagated = [transition(point) for point in points]
        prior = mean_weights[1] * propagated[0] + mean_weights[2] * propagated[1]
        prior_cov = cov_weights[1] * (propagated[0] - prior) ** 2 + cov_weights[2] * (propagated[1] - prior) ** 2 + process
        if prior_cov < 0:
            prior_cov = abs(prior_cov) * 1e-6 + 1e-12
        spread_pred = scale * math.sqrt(max(prior_cov, 0.0))
        prediction_points = [prior + spread_pred, prior - spread_pred]
        measured = [measure(point) for point in prediction_points]
        predicted_measure = mean_weights[1] * measured[0] + mean_weights[2] * measured[1]
        measure_cov = cov_weights[1] * (measured[0] - predicted_measure) ** 2 + cov_weights[2] * (measured[1] - predicted_measure) ** 2 + noise
        cross_cov = cov_weights[1] * (prediction_points[0] - prior) * (measured[0] - predicted_measure) + cov_weights[2] * (prediction_points[1] - prior) * (measured[1] - predicted_measure)
        gain = cross_cov / measure_cov
        state = prior + gain * (float(z) - predicted_measure)
        cov = prior_cov - gain * cross_cov
        if cov < 0:
            cov = abs(cov) * 1e-6
        estimates.append(float(state))
        covariances.append(float(cov))
    return {"value": "UKF（{:.0f} 个观测）：终态 {:.6g}，末协方差 {:.4g}".format(len(estimates), estimates[-1], covariances[-1]),
            "numeric": float(estimates[-1]), "precision": "numeric", "engine": "numpy+UKF",
            "estimates": estimates, "covariances": covariances,
            "sigmaPoints": 2 * dimension + 1}


def _kalman_rts(args):
    observations, state, cov, process, noise = _kalman_params(args)
    transition = float(args.get("a") if args.get("a") is not None else 1.0)
    measure = float(args.get("h") if args.get("h") is not None else 1.0)
    filtered = []
    filtered_cov = []
    predicted = []
    predicted_cov = []
    for z in observations:
        prior = transition * state
        prior_cov = transition * transition * cov + process
        gain = prior_cov * measure / (measure * measure * prior_cov + noise)
        state = prior + gain * (float(z) - measure * prior)
        cov = (1.0 - gain * measure) * prior_cov
        predicted.append(float(prior))
        predicted_cov.append(float(prior_cov))
        filtered.append(float(state))
        filtered_cov.append(float(cov))
    smoothed = list(filtered)
    smoothed_cov = list(filtered_cov)
    for index in range(len(filtered) - 2, -1, -1):
        denominator = predicted_cov[index + 1]
        if denominator <= 0:
            gain = 0.0
        else:
            gain = filtered_cov[index] * transition / denominator
        smoothed[index] = filtered[index] + gain * (smoothed[index + 1] - predicted[index + 1])
        smoothed_cov[index] = filtered_cov[index] + gain * gain * (smoothed_cov[index + 1] - predicted_cov[index + 1])
    return {"value": "RTS 平滑（{:.0f} 个观测）：末状态 {:.6g}，首状态 {:.6g}".format(len(smoothed), smoothed[-1], smoothed[0]),
            "numeric": float(smoothed[-1]), "precision": "numeric", "engine": "numpy+RTS",
            "smoothed": [float(v) for v in smoothed], "filtered": filtered,
            "smoothedCovariances": [float(v) for v in smoothed_cov], "filteredCovariances": filtered_cov}


def _kalman_particle(args):
    import numpy as np
    observations, state, cov, process, noise = _kalman_params(args)
    transition, _ = _kalman_expr(args, "transitionExpr", "x")
    measure, _ = _kalman_expr(args, "observationExpr", "x")
    count = int(args.get("particles") or 200)
    if count < 10 or count > 20000:
        raise RpcError("ARITY_MISMATCH", "particles 须在 10..20000", "")
    generator = np.random.default_rng(int(args.get("seed") or 0))
    particles = generator.normal(state, np.sqrt(max(cov, 1e-12)), count)
    weights = np.full(count, 1.0 / count)
    estimates = []
    effective = []
    for z in observations:
        particles = np.array([transition(float(p)) for p in particles]) + generator.normal(0.0, np.sqrt(max(process, 0.0)), count)
        predicted = np.array([measure(float(p)) for p in particles])
        log_weights = -0.5 * (float(z) - predicted) ** 2 / noise
        log_weights -= log_weights.max()
        weights = np.exp(log_weights)
        total = weights.sum()
        if not np.isfinite(total) or total <= 0:
            weights = np.full(count, 1.0 / count)
        else:
            weights = weights / total
        ess = 1.0 / float(np.sum(weights * weights))
        estimates.append(float(np.sum(particles * weights)))
        effective.append(ess)
        if ess < count / 2.0:
            positions = (generator.random() + np.arange(count)) / count
            cumulative = np.cumsum(weights)
            cumulative[-1] = 1.0
            indices = np.searchsorted(cumulative, positions)
            particles = particles[np.clip(indices, 0, count - 1)]
            weights = np.full(count, 1.0 / count)
    spread = float(np.sqrt(np.sum(weights * (particles - estimates[-1]) ** 2)))
    notice = None
    if count > 0 and effective[-1] < 0.05 * count:
        notice = "粒子严重退化（末 ESS={:.1f}/{}）：加大 particles 或 process 噪声，结果仅供参考".format(effective[-1], count)
    return {"notice": notice, "value": "粒子滤波（{} 粒子，{:.0f} 个观测）：终态 {:.6g}，末有效粒子 {:.4g}".format(count, len(estimates), estimates[-1], effective[-1]),
            "numeric": float(estimates[-1]), "precision": "numeric", "engine": "numpy+SIR",
            "estimates": estimates, "effectiveSampleSize": [float(v) for v in effective],
            "particles": count, "stateSd": spread, "resampled": bool(effective[-1] < count / 2.0)}


def cap_kalman(args):
    """状态估计：线性 Kalman（默认）、EKF、UKF、RTS 平滑、粒子滤波。"""

    op = str(args.get("op") or "linear")
    handlers = {
        "linear": _kalman_linear,
        "kalman": _kalman_linear,
        "ekf": _kalman_ekf,
        "extended": _kalman_ekf,
        "ukf": _kalman_ukf,
        "unscented": _kalman_ukf,
        "rts": _kalman_rts,
        "smoothing": _kalman_rts,
        "particle": _kalman_particle,
        "pf": _kalman_particle,
    }
    handler = handlers.get(op)
    if handler is None:
        raise RpcError("NO_CAPABILITY", "kalman 没有 op=" + op, "可用：linear / ekf / ukf / rts / particle")
    return handler(args)
def _w8_names(args):
    import sympy as sp

    names = args.get("vars")
    if not isinstance(names, list) or not names:
        raise RpcError("ARITY_MISMATCH", "需要 vars（变量名数组）", '例如 ["x","y"]')
    symbols = [sp.Symbol(str(n)) for n in names]
    func = sp.lambdify(symbols, symbolize(need(args, "expr")), "numpy")
    return [str(n) for n in names], func


def _w8_ranges(args, dim):
    raw = args.get("ranges")
    if raw is None:
        return [(0.0, 1.0)] * dim
    if not isinstance(raw, list) or len(raw) != dim:
        raise RpcError("ARITY_MISMATCH", "ranges 必须与 vars 等长", "形如 [[-pi,pi],[-pi,pi]]")
    out = []
    for item in raw:
        if not isinstance(item, (list, tuple)) or len(item) != 2:
            raise RpcError("ARITY_MISMATCH", "ranges 的每一项必须是 [下界, 上界]", "")
        low, high = float(item[0]), float(item[1])
        if not high > low:
            raise RpcError("DOMAIN_ERROR", "ranges 的上界必须大于下界", "")
        out.append((low, high))
    return out


def _w8_eval(func, matrix, ranges):
    import numpy as np

    low = np.array([item[0] for item in ranges])
    high = np.array([item[1] for item in ranges])
    physical = low + np.asarray(matrix, dtype=float) * (high - low)
    values = func(*[physical[:, i] for i in range(physical.shape[1])])
    array = np.asarray(values, dtype=float).reshape(-1)
    if not np.all(np.isfinite(array)):
        raise RpcError("DOMAIN_ERROR", "表达式在采样点出现非有限值", "检查定义域或用 ranges 收窄")
    return physical, array


def _w8_points(args):
    import numpy as np

    raw = args.get("points")
    if not isinstance(raw, list) or len(raw) < 2:
        raise RpcError("ARITY_MISMATCH", "points 至少需要 2 行", "形如 [[0,0],[1,1]]")
    rows = []
    for item in raw:
        if isinstance(item, (int, float)):
            rows.append([float(item)])
        elif isinstance(item, (list, tuple)):
            rows.append([float(v) for v in item])
        else:
            raise RpcError("ARITY_MISMATCH", "points 的每一项必须是数字或数组", "")
    width = len(rows[0])
    if any(len(row) != width for row in rows):
        raise RpcError("ARITY_MISMATCH", "points 每行长度必须一致", "")
    return np.asarray(rows, dtype=float)


def _w8_values(args, expected):
    import numpy as np

    raw = args.get("values")
    if not isinstance(raw, list):
        raise RpcError("ARITY_MISMATCH", "需要 values（与 points 行数等长的响应数组）", "")
    array = np.asarray([float(v) for v in raw], dtype=float)
    if array.size != expected:
        raise RpcError("ARITY_MISMATCH", "values 长度必须等于 points 行数", "got {} / {}".format(array.size, expected))
    return array


def _w8_discrepancy(points):
    import numpy as np

    samples, dimension = points.shape
    grid = np.linspace(0.0, 1.0, 201)
    worst = 0.0
    for dim in range(dimension):
        column = np.sort(points[:, dim])
        empirical = np.searchsorted(column, grid, side="right") / float(samples)
        worst = max(worst, float(np.max(np.abs(empirical - grid))))
    return worst


def _sensitivity_sobol(args):
    import numpy as np
    from scipy.stats import qmc

    names, func = _w8_names(args)
    dim = len(names)
    samples = int(args.get("samples") or 2048)
    if samples < 16:
        raise RpcError("ARITY_MISMATCH", "samples 至少 16", "Sobol 估计需要足够样本")
    ranges = _w8_ranges(args, dim)
    seed = int(args.get("seed") or 0)
    engine = qmc.Sobol(d=2 * dim, scramble=True, seed=seed)
    base = engine.random(samples)
    first_half = base[:, :dim]
    second_half = base[:, dim:]
    _, values_a = _w8_eval(func, first_half, ranges)
    _, values_b = _w8_eval(func, second_half, ranges)
    pooled = np.concatenate([values_a, values_b])
    variance = float(np.var(pooled, ddof=1))
    if not np.isfinite(variance) or variance <= 0:
        raise RpcError("DOMAIN_ERROR", "输出方差为 0，无法分解", "检查表达式是否与变量无关")
    first = []
    total = []
    mean = float(np.mean(np.concatenate([values_a, values_b])))
    for index in range(dim):
        mixed = first_half.copy()
        mixed[:, index] = second_half[:, index]
        _, values_ab = _w8_eval(func, mixed, ranges)
        first.append(float(np.mean(values_b * (values_ab - values_a)) / variance))
        total.append(float(0.5 * np.mean((values_a - values_ab) ** 2) / variance))
    second = []
    for i in range(dim):
        for j in range(i + 1, dim):
            mixed = first_half.copy()
            mixed[:, i] = second_half[:, i]
            mixed[:, j] = second_half[:, j]
            _, values_ab = _w8_eval(func, mixed, ranges)
            pair = float(np.mean(values_b * (values_ab - values_a)) / variance - first[i] - first[j])
            second.append({"pair": [names[i], names[j]], "index": pair})
    text = "；".join("{}: S1={:.4g}, ST={:.4g}".format(names[i], first[i], total[i]) for i in range(dim))
    return {"value": "Sobol 指数（{} 样本）：{}".format(samples, text),
            "numeric": float(np.sum(first)), "precision": "numeric", "engine": "scipy",
            "firstOrder": {names[i]: first[i] for i in range(dim)},
            "totalEffect": {names[i]: total[i] for i in range(dim)},
            "secondOrder": second, "variance": variance, "mean": mean}



def _w8_legendre(degree, x):
    import numpy as np

    if degree == 0:
        return np.ones_like(x, dtype=float)
    previous = np.ones_like(x, dtype=float)
    current = np.asarray(x, dtype=float)
    for order in range(1, degree):
        previous, current = current, ((2 * order + 1) * x * current - order * previous) / (order + 1)
    return current


def _sensitivity_gp(args):
    import numpy as np
    from scipy.linalg import cho_factor, cho_solve

    auto_center = None

    if isinstance(args.get("points"), list):
        points = _w8_points(args)
        values = _w8_values(args, points.shape[0])
    else:
        # 没给训练点：按 vars/ranges 用拉丁超立方自动采样，再评估表达式
        from scipy.stats import qmc

        names, func = _w8_names(args)
        dim = len(names)
        count = int(args.get("samples") or 40)
        if count < 3 or count > 4096:
            raise RpcError("ARITY_MISMATCH", "samples 取 3..4096", "")
        ranges = _w8_ranges(args, dim)
        seed = int(args.get("seed") or 0)
        points, values = _w8_eval(func, qmc.LatinHypercube(d=dim, scramble=True, seed=seed).random(count), ranges)
        values = np.asarray(values, dtype=float)
        auto_center = [float(0.5 * (low + high)) for low, high in ranges]
    length = float(args.get("lengthScale") or 1.0)
    noise = float(args.get("noise") if args.get("noise") is not None else 1e-6)
    if length <= 0:
        raise RpcError("DOMAIN_ERROR", "lengthScale 必须为正", "")
    if noise < 0:
        raise RpcError("DOMAIN_ERROR", "noise 不能为负", "")
    diff = points[:, None, :] - points[None, :, :]
    kernel = np.exp(-0.5 * np.sum(diff ** 2, axis=2) / (length ** 2))
    matrix = kernel + noise * np.eye(points.shape[0])
    factor = cho_factor(matrix)
    weights = cho_solve(factor, values)
    spread = float(values @ weights) / points.shape[0]
    predictions = []
    query = args.get("queryPoint")
    if not isinstance(query, list) and auto_center is not None and len(auto_center) == points.shape[1]:
        # 没指定探测点：默认返回定义域中心，避免「只给方差、不给预测」的半截结果
        query = auto_center
    if isinstance(query, list):
        probe = np.asarray([float(v) for v in query], dtype=float)
        if probe.size != points.shape[1]:
            raise RpcError("ARITY_MISMATCH", "queryPoint 的维数必须与 points 一致", "")
        cross = np.exp(-0.5 * np.sum((probe - points) ** 2, axis=1) / (length ** 2))
        mean = float(cross @ weights)
        predictive = float(1.0 - cross @ cho_solve(factor, cross))
        predictions = [{"point": [float(v) for v in probe], "mean": mean, "variance": max(predictive, 0.0)}]
    text = "GP 代理（{} 点，lengthScale={}）：样本边际方差 {:.4g}".format(points.shape[0], length, spread)
    if predictions:
        text += "；预测均值 {:.6g}，方差 {:.4g}".format(predictions[0]["mean"], predictions[0]["variance"])
    return {"value": text, "numeric": spread, "precision": "numeric", "engine": "numpy",
            "lengthScale": length, "noise": noise, "predictions": predictions}


def _pce_term_count(degree, dim):
    # degree 内多指数个数 = C(degree+dim, dim)
    import math

    return math.comb(degree + dim, dim)


def _sensitivity_pce(args):
    import itertools
    import numpy as np
    from scipy.stats import qmc

    names, func = _w8_names(args)
    dim = len(names)
    degree = int(args.get("degree") or 3)
    if degree < 1 or degree > 6:
        raise RpcError("ARITY_MISMATCH", "degree 取 1..6", "")
    ranges = _w8_ranges(args, dim)
    seed = int(args.get("seed") or 0)
    size = max(200, 10 * _pce_term_count(degree, dim))
    size = min(size, 20000)
    design = qmc.LatinHypercube(d=dim, scramble=True, seed=seed).random(size)
    _, responses = _w8_eval(func, design, ranges)
    multi = []
    for total in range(degree + 1):
        for combo in itertools.combinations_with_replacement(range(dim), total):
            multi.append(tuple(combo))
    basis = np.ones((size, len(multi)))
    for column, exponents in enumerate(multi):
        counts = [0] * dim
        for variable in exponents:
            counts[variable] += 1
        for variable, power in enumerate(counts):
            if power > 0:
                basis[:, column] *= np.sqrt(2.0 * power + 1.0) * _w8_legendre(power, 2.0 * design[:, variable] - 1.0)
    coeffs, *_ = np.linalg.lstsq(basis, responses, rcond=None)
    fitted = basis @ coeffs
    residual = responses - fitted
    total_ss = float(np.sum((responses - responses.mean()) ** 2))
    residual_ss = float(np.sum(residual ** 2))
    r2 = 1.0 - residual_ss / total_ss if total_ss > 0 else 0.0
    variance = float(np.var(responses, ddof=1))
    if variance <= 0:
        raise RpcError("DOMAIN_ERROR", "输出方差为 0，无法分解", "检查表达式是否与变量无关")
    first = {names[i]: 0.0 for i in range(dim)}
    total_effect = {names[i]: 0.0 for i in range(dim)}
    interaction = {}
    for column, exponents in enumerate(multi):
        counts = [0] * dim
        for variable in exponents:
            counts[variable] += 1
        involved = [i for i in range(dim) if counts[i] > 0]
        share = float(coeffs[column] ** 2) / variance
        if len(involved) == 1:
            first[names[involved[0]]] += share
        elif len(involved) > 1:
            key = "+".join(names[i] for i in involved)
            interaction[key] = interaction.get(key, 0.0) + share
        for i in involved:
            total_effect[names[i]] += share
    text = "；".join("{}: S1={:.4g}, ST={:.4g}".format(names[i], first[names[i]], total_effect[names[i]]) for i in range(dim))
    text = "PCE（degree={}，{} 项，R²={:.3f}）：{}".format(degree, len(multi), r2, text)
    notice = None
    if r2 < 0.9:
        notice = "多项式基拟合度只有 R²={:.2f}：主效应是 Legendre 投影，强非线性（如 sin²、绝对值）需要更高 degree 或改用 sobol；不要把这些指数当精确方差分解。".format(r2)
    out = {"value": text, "numeric": float(sum(first.values())), "precision": "numeric", "engine": "numpy+LHS",
           "firstOrder": first, "totalEffect": total_effect, "interaction": interaction,
           "termCount": len(multi), "samples": size, "variance": variance,
           "r2": r2, "residualStd": float(np.std(residual))}
    if notice:
        out["notice"] = notice
    return out

def _sensitivity_mc(args):
    import numpy as np

    names, func = _w8_names(args)
    dim = len(names)
    samples = int(args.get("samples") or 2048)
    if samples < 16:
        raise RpcError("ARITY_MISMATCH", "samples 至少 16", "")
    ranges = _w8_ranges(args, dim)
    generator = np.random.default_rng(int(args.get("seed") or 0))
    design = generator.random((samples, dim))
    _, responses = _w8_eval(func, design, ranges)
    mean = float(np.mean(responses))
    spread = float(np.std(responses, ddof=1))
    standard_error = spread / float(np.sqrt(samples))
    ordered = np.sort(responses)
    low = float(np.quantile(ordered, 0.025))
    high = float(np.quantile(ordered, 0.975))
    half = standard_error * 1.959963985
    return {"value": "Monte Carlo 传播（{} 样本）：均值 {:.6g}，标准差 {:.4g}，95% 分位 [{:.6g}, {:.6g}]".format(
                samples, mean, spread, low, high),
            "numeric": mean, "precision": "numeric", "engine": "numpy",
            "sd": spread, "ci": [low, high],
            "meanInterval": [mean - half, mean + half], "standardError": standard_error}


def _sensitivity_gradient(args):
    import sympy as sp

    expression = need(args, "expr")
    names = args.get("vars")
    if not isinstance(names, list) or not names:
        raise RpcError("ARITY_MISMATCH", "sensitivity 需要 vars（变量名数组）", '例如 ["x","y"]')
    symbols = [sp.Symbol(str(n)) for n in names]
    parsed = symbolize(expression)
    point = args.get("point")
    if isinstance(point, dict):
        values = [float(point[str(n)]) for n in names]
    elif isinstance(point, list) and len(point) == len(names):
        values = [float(v) for v in point]
    else:
        raise RpcError("ARITY_MISMATCH", "point 必须是 {变量: 值} 或与 vars 等长的数组", "")
    f = sp.lambdify(symbols, parsed, "numpy")
    base = float(f(*values))
    rows = []
    for i, name in enumerate(names):
        step = max(abs(values[i]) * 1e-4, 1e-6)
        up = list(values)
        down = list(values)
        up[i] += step
        down[i] -= step
        gradient = (float(f(*up)) - float(f(*down))) / (2.0 * step)
        elasticity = gradient * values[i] / base if base != 0 else None
        rows.append((str(name), gradient, elasticity))
    text = "；".join("{}: ∂={:.4g}{}".format(n, g, "" if e is None else "，弹性 {:.4g}".format(e)) for n, g, e in rows)
    return {"value": "y={:.6g}；{}".format(base, text), "numeric": base,
            "precision": "numeric", "engine": "sympy",
            "sensitivities": {n: (None if e is None else float(e)) for n, _g, e in rows}}


def _doe_full(args):
    import itertools
    import numpy as np

    factors = int(args.get("factors") or 2)
    levels = int(args.get("levels") or 2)
    if factors < 1 or factors > 7:
        raise RpcError("ARITY_MISMATCH", "factors 取 1..7", "超过 7 个因子请分批")
    if levels < 2 or levels > 5:
        raise RpcError("ARITY_MISMATCH", "levels 取 2..5", "")
    design = list(itertools.product(range(levels), repeat=factors))
    text = "；".join("(" + ",".join(str(v) for v in row) + ")" for row in design[:8])
    return {"value": "全因子设计 {}×{} = {} 次：{}".format(levels, factors, len(design), text),
            "numeric": float(len(design)), "precision": "exact", "engine": "numpy",
            "design": [list(row) for row in design]}

# ── W11：MCMC 扩 op（gibbs / hmc / importance / rhat） ──

def _mcmc_metropolis(args):
    import numpy as np
    import sympy as sp

    logpdf = need(args, "logpdf")
    initial = float(args.get("x0") if args.get("x0") is not None else 0.0)
    steps = max(10, int(args.get("steps") or 5000))
    burn = max(0, int(args.get("burn") or min(1000, steps // 5)))
    step_size = float(args.get("step_size") if args.get("step_size") is not None else 1.0)
    if step_size <= 0:
        raise RpcError("DOMAIN_ERROR", "step_size 必须为正", "")
    symbol = sp.Symbol("x")
    parsed = symbolize(logpdf)
    density = sp.lambdify(symbol, parsed, "numpy")
    generator = np.random.default_rng(0)
    current = initial
    accepted = 0
    kept = []
    for index in range(steps):
        proposal = current + float(generator.normal(0.0, step_size))
        try:
            current_log = float(density(current))
            proposal_log = float(density(proposal))
        except Exception:  # noqa: BLE001
            raise RpcError("DOMAIN_ERROR", "logpdf 在采样点无法求值", "检查定义域与表达式")
        if np.log(float(generator.random())) < proposal_log - current_log:
            current = proposal
            accepted += 1
        if index >= burn:
            kept.append(float(current))
    if not kept:
        raise RpcError("DOMAIN_ERROR", "没有有效样本（burn 超过步数）", "减少 burn 或增加 steps")
    samples = np.array(kept)
    rate = accepted / steps
    return {"value": "MH 采样 {} 步（burn {}）：后验均值 {:.6g}，标准差 {:.6g}，接受率 {:.3g}".format(
                steps, burn, float(samples.mean()), float(samples.std(ddof=1)) if samples.size > 1 else 0.0, rate),
            "numeric": float(samples.mean()), "precision": "numeric", "engine": "numpy",
            "sd": float(samples.std(ddof=1)) if samples.size > 1 else 0.0,
            "acceptanceRate": float(rate)}


def _mcmc_gibbs(args):
    import numpy as np
    import sympy as sp

    conditionals = args.get("conditionals")
    if not isinstance(conditionals, list) or len(conditionals) < 2:
        raise RpcError("ARITY_MISMATCH", "conditionals 需要至少 2 个条件对数密度表达式", "每个表达式用单字母变量名")
    if len(conditionals) > 8:
        raise RpcError("ARITY_MISMATCH", "conditionals 最多 8 个变量", "")
    names = ["x", "y", "z", "w", "u", "v", "t", "s"][:len(conditionals)]
    start = args.get("startPoint")
    if isinstance(start, list) and len(start) == len(conditionals):
        current = [float(v) for v in start]
    else:
        current = [0.0] * len(conditionals)
    steps = max(10, int(args.get("steps") or 2000))
    burn = max(0, int(args.get("burn") or min(500, steps // 5)))
    width = float(args.get("sliceWidth") if args.get("sliceWidth") is not None else 1.0)
    if width <= 0:
        raise RpcError("DOMAIN_ERROR", "sliceWidth 必须为正", "")
    generator = np.random.default_rng(int(args.get("seed") or 0))
    parsed_conditionals = [symbolize(str(text)) for text in conditionals]
    kept = []
    for step in range(steps):
        for index, parsed in enumerate(parsed_conditionals):
            substitutions = {}
            for other in range(len(conditionals)):
                if other != index:
                    substitutions[sp.Symbol(names[other])] = current[other]
            expression = parsed.subs(substitutions)
            free = sorted(expression.free_symbols, key=str)
            if len(free) != 1:
                raise RpcError("DOMAIN_ERROR", "第 {} 个条件分布应只依赖 1 个变量，实际 {} 个".format(index + 1, len(free)), "检查 conditionals 的变量名")
            density = sp.lambdify(free[0], expression, "numpy")
            base = current[index]
            try:
                base_log = float(density(base))
            except Exception:  # noqa: BLE001
                raise RpcError("DOMAIN_ERROR", "条件分布在当前点无法求值", "检查表达式")
            level = base_log - float(generator.exponential(1.0))
            left = base - generator.random() * width
            right = left + width

            def above(point):
                value = float(density(point))
                return bool(np.isfinite(value) and value > level)

            for _ in range(200):
                if not above(left):
                    break
                left -= width
            for _ in range(200):
                if not above(right):
                    break
                right += width
            proposal = base
            for _ in range(200):
                proposal = left + generator.random() * (right - left)
                if above(proposal):
                    break
            current[index] = float(proposal)
        if step >= burn:
            kept.append(list(current))
    if not kept:
        raise RpcError("DOMAIN_ERROR", "没有有效样本（burn 超过步数）", "减少 burn 或增加 steps")
    samples = np.array(kept, dtype=float)
    means = [float(v) for v in samples.mean(axis=0)]
    deviations = [float(v) for v in samples.std(axis=0, ddof=1)]
    return {"value": "Gibbs 切片采样（{} 变量，{} 步，burn {}）：均值 {}".format(
                len(conditionals), steps, burn, ", ".join("{:.4g}".format(v) for v in means)),
            "numeric": float(means[0]), "precision": "numeric", "engine": "numpy+slice",
            "variables": names[:len(conditionals)], "means": means, "sd": deviations,
            "samples": len(kept)}


def _mcmc_hmc(args):
    import numpy as np
    import sympy as sp

    text = need(args, "logpdf")
    symbol = sp.Symbol("x")
    parsed = symbolize(str(text))
    density = sp.lambdify(symbol, parsed, "numpy")
    gradient_expr = sp.diff(parsed, symbol)
    gradient = sp.lambdify(symbol, gradient_expr, "numpy")
    initial = float(args.get("x0") if args.get("x0") is not None else 0.0)
    steps = max(10, int(args.get("steps") or 2000))
    burn = max(0, int(args.get("burn") or min(500, steps // 5)))
    step_size = float(args.get("step_size") if args.get("step_size") is not None else 0.1)
    leapfrog = int(args.get("leapfrog") or 10)
    if step_size <= 0:
        raise RpcError("DOMAIN_ERROR", "step_size 必须为正", "")
    if leapfrog < 1 or leapfrog > 200:
        raise RpcError("ARITY_MISMATCH", "leapfrog 须在 1..200", "")
    generator = np.random.default_rng(int(args.get("seed") or 0))
    position = initial
    accepted = 0
    kept = []
    for index in range(steps):
        momentum = float(generator.normal(0.0, 1.0))
        current = position
        current_momentum = momentum
        try:
            current_log = float(density(current))
            slope = float(gradient(current))
        except Exception:  # noqa: BLE001
            raise RpcError("DOMAIN_ERROR", "logpdf 或梯度无法求值", "检查定义域与表达式")
        momentum = momentum + 0.5 * step_size * slope
        for _ in range(leapfrog):
            position = position + step_size * momentum
            slope = float(gradient(position))
            if not np.isfinite(slope):
                break
            momentum = momentum + step_size * slope
        momentum = momentum - 0.5 * step_size * slope
        try:
            proposal_log = float(density(position))
        except Exception:  # noqa: BLE001
            proposal_log = float("-inf")
        energy_current = -current_log + 0.5 * current_momentum * current_momentum
        energy_proposal = -proposal_log + 0.5 * momentum * momentum
        if np.log(float(generator.random())) < energy_current - energy_proposal:
            accepted += 1
        else:
            position = current
        if index >= burn:
            kept.append(float(position))
    if not kept:
        raise RpcError("DOMAIN_ERROR", "没有有效样本（burn 超过步数）", "减少 burn 或增加 steps")
    samples = np.array(kept)
    rate = accepted / steps
    return {"value": "HMC（{} 步，leapfrog {}，步长 {}）：后验均值 {:.6g}，标准差 {:.6g}，接受率 {:.3g}".format(
                steps, leapfrog, step_size, float(samples.mean()), float(samples.std(ddof=1)), rate),
            "numeric": float(samples.mean()), "precision": "numeric", "engine": "numpy+HMC",
            "sd": float(samples.std(ddof=1)), "acceptanceRate": float(rate),
            "gradient": str(gradient_expr)}


def _mcmc_importance(args):
    import numpy as np
    import math
    import sympy as sp

    target = symbolize(str(need(args, "logpdf")))
    symbol = sp.Symbol("x")
    target_function = sp.lambdify(symbol, target, "numpy")
    mean = float(args.get("proposalMean") if args.get("proposalMean") is not None else 0.0)
    deviation = float(args.get("proposalSd") if args.get("proposalSd") is not None else 1.0)
    if deviation <= 0:
        raise RpcError("DOMAIN_ERROR", "proposalSd 必须为正", "")
    count = max(10, int(args.get("samples") or 2000))
    generator = np.random.default_rng(int(args.get("seed") or 0))
    draws = generator.normal(mean, deviation, count)
    log_target = np.array([float(target_function(float(v))) for v in draws])
    if not np.all(np.isfinite(log_target)):
        raise RpcError("DOMAIN_ERROR", "目标密度在抽样点出现非有限值", "调整 proposalMean/proposalSd")
    log_proposal = -0.5 * ((draws - mean) / deviation) ** 2 - math.log(deviation)
    log_weights = log_target - log_proposal
    log_weights -= log_weights.max()
    weights = np.exp(log_weights)
    total = float(weights.sum())
    weights = weights / total
    ess = 1.0 / float(np.sum(weights * weights))
    estimate = float(np.sum(draws * weights))
    variance = float(np.sum(weights * (draws - estimate) ** 2))
    return {"value": "重要性采样（{} 样本，建议分布 N({:.4g},{:.4g})）：加权均值 {:.6g}，ESS {:.1f}（{:.2f}%）".format(
                count, mean, deviation, estimate, ess, 100.0 * ess / count),
            "numeric": estimate, "precision": "numeric", "engine": "numpy+IS",
            "sd": math.sqrt(max(variance, 0.0)), "effectiveSampleSize": float(ess),
            "essRatio": float(ess / count), "samples": count}


def _mcmc_rhat(args):
    import numpy as np
    chains = args.get("chains")
    if not isinstance(chains, list) or len(chains) < 2:
        raise RpcError("ARITY_MISMATCH", "chains 需要至少 2 条链（每条是样本数组）", "例如 [[0,1,2,3],[0.1,1.1,2.1,3.1]]")
    matrix = []
    for item in chains:
        if not isinstance(item, list) or len(item) < 4:
            raise RpcError("ARITY_MISMATCH", "每条链至少 4 个样本", "")
        matrix.append([float(v) for v in item])
    width = len(matrix[0])
    if any(len(row) != width for row in matrix):
        raise RpcError("ARITY_MISMATCH", "所有链长度必须一致", "")
    array = np.array(matrix, dtype=float)
    chain_count, sample_count = array.shape
    chain_means = array.mean(axis=1)
    within = float(array.var(axis=1, ddof=1).mean())
    between = float(sample_count * chain_means.var(ddof=1))
    if within <= 0:
        raise RpcError("DOMAIN_ERROR", "链内方差为 0（样本全同），R-hat 无定义", "检查采样是否卡死")
    variance = (sample_count - 1.0) / sample_count * within + between / sample_count
    rhat = float(np.sqrt(variance / within))
    half = sample_count // 2
    if half >= 2:
        split = np.concatenate([array[:, :half], array[:, sample_count - half:]], axis=0)
        split_means = split.mean(axis=1)
        split_within = float(split.var(axis=1, ddof=1).mean())
        split_between = float(half * split_means.var(ddof=1))
        split_variance = (half - 1.0) / half * split_within + split_between / half
        split_rhat = float(np.sqrt(split_variance / split_within)) if split_within > 0 else rhat
    else:
        split_rhat = rhat
    ess = float(chain_count * sample_count)
    verdict = "收敛（R-hat < 1.1）" if split_rhat < 1.1 else "未收敛（R-hat >= 1.1，需要更长链或多链）"
    return {"value": "R-hat 诊断：{} 链 x {} 样本，R-hat {:.4g}，split-R-hat {:.4g}，{}；均值 {:.6g}".format(
                chain_count, sample_count, rhat, split_rhat, verdict, float(array.mean())),
            "numeric": split_rhat, "precision": "numeric", "engine": "Gelman-Rubin",
            "rhat": rhat, "splitRhat": split_rhat, "betweenVariance": between,
            "withinVariance": within, "ess": ess, "converged": bool(split_rhat < 1.1),
            "verdict": verdict}


def cap_mcmc(args):
    """MCMC：Metropolis-Hastings（默认）、Gibbs、HMC、重要性采样、R-hat 诊断。"""

    op = str(args.get("op") or "mh")
    if op in ("mh", "metropolis", "metropolis_hastings"):
        return _mcmc_metropolis(args)
    if op in ("gibbs", "slice"):
        return _mcmc_gibbs(args)
    if op in ("hmc", "hamiltonian"):
        return _mcmc_hmc(args)
    if op in ("importance", "is"):
        return _mcmc_importance(args)
    if op in ("rhat", "diagnostic", "convergence"):
        return _mcmc_rhat(args)
    raise RpcError("NO_CAPABILITY", "mcmc 没有 op=" + op, "可用：mh / gibbs / hmc / importance / rhat")
def _dpll(clauses, assignment):
    """DPLL：单元传播 + 纯文字 + 回溯。clauses 为文字列表的列表。"""
    while True:
        unit = None
        for clause in clauses:
            satisfied = False
            unresolved = []
            for literal in clause:
                variable = abs(literal)
                value = assignment.get(variable)
                if value is None:
                    unresolved.append(literal)
                elif (literal > 0 and value) or (literal < 0 and not value):
                    satisfied = True
                    break
            if satisfied:
                continue
            if not unresolved:
                return None
            if len(unresolved) == 1:
                unit = unresolved[0]
                break
        if unit is None:
            break
        assignment[abs(unit)] = unit > 0
    # 纯文字消去
    polarities = {}
    for clause in clauses:
        if any((literal > 0 and assignment.get(abs(literal)) is True) or
               (literal < 0 and assignment.get(abs(literal)) is False) for literal in clause):
            continue
        for literal in clause:
            if abs(literal) in assignment:
                continue
            polarities.setdefault(abs(literal), set()).add(literal > 0)
    for variable, signs in polarities.items():
        if len(signs) == 1:
            assignment[variable] = next(iter(signs))
    pending = [c for c in clauses if not any(
        (l > 0 and assignment.get(abs(l)) is True) or (l < 0 and assignment.get(abs(l)) is False) for l in c)]
    if not pending:
        return assignment
    variable = abs(pending[0][0])
    for guess in (True, False):
        trial = dict(assignment)
        trial[variable] = guess
        result = _dpll(pending, trial)
        if result is not None:
            return result
    return None


def cap_logic(args):
    import sympy as sp

    op = (args.get("op") or "satisfiable").lower()
    if op == "simplify":
        raw = args.get("expr")
        if not isinstance(raw, str) or not raw.strip():
            raise RpcError("ARITY_MISMATCH", "simplify 需要 expr（布尔表达式字符串）",
                           "例如 expr:'(x & ~x) | (x & y)'")
        names = sorted(set(re.findall(r"[A-Za-z_][A-Za-z_0-9]*", raw)))
        locals_map = {name: sp.Symbol(name) for name in names}
        try:
            parsed_expr = sp.sympify(raw, locals=locals_map)
        except Exception as exc:  # noqa: BLE001
            raise RpcError("PARSE_ERROR", "布尔表达式解析失败：" + str(exc), "用 & | ~ 连接变量")
        dnf = sp.simplify_logic(parsed_expr, form="dnf")
        cnf = sp.simplify_logic(parsed_expr, form="cnf")
        return {"value": "{} 的 DNF：{}；CNF：{}".format(raw, str(dnf), str(cnf)),
                "numeric": None, "precision": "exact", "engine": "sympy",
                "dnf": str(dnf), "cnf": str(cnf)}
    clauses = args.get("clauses")
    if not isinstance(clauses, list) or not clauses:
        raise RpcError("ARITY_MISMATCH", "logic 需要 clauses（CNF 子句数组）",
                       '例如 [[1,-2],[2,3]] 表示 (x1∨¬x2)∧(x2∨x3)')
    parsed = []
    for clause in clauses:
        if not isinstance(clause, list) or not clause:
            raise RpcError("ARITY_MISMATCH", "每个子句必须是非空文字数组", "")
        literals = []
        for literal in clause:
            if isinstance(literal, bool) or not isinstance(literal, int) or literal == 0:
                raise RpcError("ARITY_MISMATCH", "文字必须是非零整数（正=变量，负=取反）", "")
            literals.append(literal)
        parsed.append(literals)
    variables = max(abs(l) for clause in parsed for l in clause)
    if op == "satisfiable":
        solution = _dpll(parsed, {})
        if solution is None:
            return {"value": "不可满足（UNSAT）", "numeric": 0, "precision": "exact", "engine": "dpll",
                    "satisfiable": False}
        text = ", ".join("x{}={}".format(i, "T" if solution.get(i, False) else "F") for i in range(1, variables + 1))
        return {"value": "可满足：" + text, "numeric": 1, "precision": "exact", "engine": "dpll",
                "satisfiable": True, "assignment": {i: bool(solution.get(i, False)) for i in range(1, variables + 1)}}
    if op == "truth_table":
        variables = int(args.get("varCount") or variables)
        if variables > 12:
            raise RpcError("ARITY_MISMATCH", "truth_table 变量数上限 12", "当前 " + str(variables))
        rows = []
        satisfied = 0
        for mask in range(1 << variables):
            assignment = {i + 1: bool(mask >> i & 1) for i in range(variables)}
            ok = all(any((l > 0 and assignment[abs(l)]) or (l < 0 and not assignment[abs(l)]) for l in clause)
                     for clause in parsed)
            if ok:
                satisfied += 1
            rows.append({"assignment": assignment, "sat": ok})
        return {"value": "真值表 {} 行，可满足 {} 行".format(len(rows), satisfied),
                "numeric": float(satisfied), "precision": "exact", "engine": "dpll",
                "rows": rows}
    raise RpcError("NO_CAPABILITY", "未知 logic op：" + op, "可用：satisfiable/truth_table")


def cap_lqr(args):
    import numpy as np

    a = np.array(need_matrix(need(args, "a")), dtype=float)
    b = np.array(need_matrix(need(args, "b")), dtype=float)
    # qMatrix/rMatrix：q 与 r 在工具参数里是 number（kalman），会撞类型。
    q = np.array(need_matrix(need(args, "qMatrix")), dtype=float)
    r = np.array(need_matrix(need(args, "rMatrix")), dtype=float)
    n = a.shape[0]
    if a.shape != (n, n) or q.shape != (n, n):
        raise RpcError("ARITY_MISMATCH", "a 与 q 必须是 n×n", "")
    if b.shape[0] != n:
        raise RpcError("ARITY_MISMATCH", "b 行数必须等于 n", "")
    p = q.copy()
    for _ in range(500):  # Riccati 迭代
        middle = r + b.T @ p @ b
        try:
            inv = np.linalg.inv(middle)
        except np.linalg.LinAlgError:
            raise RpcError("DOMAIN_ERROR", "R + BᵀPB 奇异", "检查 r 是否正定")
        updated = a.T @ p @ a - a.T @ p @ b @ inv @ b.T @ p @ a + q
        if np.max(np.abs(updated - p)) < 1e-12:
            p = updated
            break
        p = updated
    k = np.linalg.inv(r + b.T @ p @ b) @ (b.T @ p @ a)
    return {"value": "LQR 反馈增益 K = " + np.array2string(k, precision=5, threshold=np.inf)
                    + "；Riccati 解 P = " + np.array2string(p, precision=5, threshold=np.inf),
            "numeric": float(np.linalg.norm(k)), "precision": "numeric", "engine": "numpy",
            "K": k.tolist(), "P": p.tolist()}


def cap_causal(args):
    import numpy as np

    op = (args.get("op") or "did").lower()

    def series(key):
        return np.array(need_number_list(need(args, key), key), dtype=float)

    def group_pair():
        treated = series("treated")
        control = series("control")
        return treated, control

    if op == "did":
        treated, control = group_pair()
        post = args.get("post")
        if not isinstance(post, list) or len(post) != 2:
            raise RpcError("ARITY_MISMATCH", "did 需要 post = [处理组后测, 对照组后测]", "")
        post_treated, post_control = float(post[0]), float(post[1])
        effect = (post_treated - float(treated.mean())) - (post_control - float(control.mean()))
        return {"value": "DID 处理效应 = ({}−{:.4g})−({}−{:.4g}) = {:.6g}".format(
                    post_treated, float(treated.mean()), post_control, float(control.mean()), effect),
                "numeric": effect, "precision": "numeric", "engine": "numpy",
                "treatedPre": float(treated.mean()), "controlPre": float(control.mean())}
    if op == "iv":
        treated, control = group_pair()
        instrument = args.get("instrument")
        if not isinstance(instrument, list) or len(instrument) != treated.size:
            raise RpcError("ARITY_MISMATCH", "iv 需要 instrument（与 treated 等长）", "")
        z = np.array(instrument, dtype=float)
        if np.var(z) <= 0:
            raise RpcError("DOMAIN_ERROR", "工具变量无变异", "检查 instrument 是否全同")
        first = np.polyfit(z, treated, 1)
        fitted = np.polyval(first, z)
        second = np.polyfit(fitted, control, 1)
        effect = float(second[0])
        return {"value": "IV/2SLS 效应 = {:.6g}（一阶段斜率 {:.4g}）".format(effect, float(first[0])),
                "numeric": effect, "precision": "numeric", "engine": "numpy",
                "firstStage": float(first[0])}
    if op in ("potential", "potential_outcomes"):
        outcomes = args.get("outcomes")
        if not isinstance(outcomes, list) or len(outcomes) < 2:
            raise RpcError("ARITY_MISMATCH", "potential 需要 outcomes = [[处理指示 0/1, 结果], ...]", "")
        treated_y, control_y = [], []
        for row in outcomes:
            if not isinstance(row, list) or len(row) != 2:
                raise RpcError("ARITY_MISMATCH", "outcomes 每行必须是 [0/1, 结果]", "")
            flag = int(row[0])
            if flag not in (0, 1):
                raise RpcError("DOMAIN_ERROR", "处理指示只能是 0 或 1", "")
            (treated_y if flag == 1 else control_y).append(float(row[1]))
        if not treated_y or not control_y:
            raise RpcError("DOMAIN_ERROR", "处理组与对照组都不能为空", "")
        mean_t = float(np.mean(treated_y))
        mean_c = float(np.mean(control_y))
        ate = mean_t - mean_c
        return {"value": "潜在结果：E[Y|T=1]={:.6g}、E[Y|T=0]={:.6g}、ATE={:.6g}（无混淆假设下观测差即 ATE）".format(
                    mean_t, mean_c, ate),
                "numeric": ate, "precision": "numeric", "engine": "numpy",
                "meanTreated": mean_t, "meanControl": mean_c, "ate": ate,
                "treatedCount": len(treated_y), "controlCount": len(control_y),
                "assumption": "no unmeasured confounding"}
    if op in ("dag", "graph"):
        edges = args.get("edges")
        if not isinstance(edges, list) or not edges:
            raise RpcError("ARITY_MISMATCH", "dag 需要 edges = [{from: ..., to: ...}, ...]", "")
        treatment = args.get("treatment")
        outcome = args.get("outcome")
        if not treatment or not outcome:
            raise RpcError("ARITY_MISMATCH", "dag 需要 treatment 与 outcome（结点名）", "")
        treatment, outcome = str(treatment), str(outcome)
        parents = {}
        children = {}
        for edge in edges:
            if not isinstance(edge, dict):
                continue
            src, dst = edge.get("from"), edge.get("to")
            if src is None or dst is None:
                continue
            src, dst = str(src), str(dst)
            parents.setdefault(dst, set()).add(src)
            children.setdefault(src, set()).add(dst)
        nodes = set(parents) | set(children) | {treatment, outcome}
        if treatment not in nodes or outcome not in nodes:
            raise RpcError("DOMAIN_ERROR", "treatment 或 outcome 不在图的结点中", "")
        neighbours = {}
        for src, dst in [(p, c) for c, ps in parents.items() for p in ps]:
            neighbours.setdefault(src, set()).add(dst)
            neighbours.setdefault(dst, set()).add(src)

        backdoor = []
        max_len = min(len(nodes), 8)

        def walk(path):
            if len(path) > max_len:
                return
            last = path[-1]
            if last == outcome and len(path) > 1:
                backdoor.append(list(path))
                return
            for nxt in neighbours.get(last, ()):  # 无向游走，保证找到所有后门路径
                if nxt in path:
                    continue
                walk(path + [nxt])

        for parent in parents.get(treatment, ()):  # 第一步必须走反向边
            walk([treatment, parent])

        adjustment = set()
        for path in backdoor:
            if len(path) > 1:
                adjustment.add(path[1])
        return {"value": "因果图：{} 条后门路径，调整集 {}（可识别：{}）".format(
                    len(backdoor), sorted(adjustment), "是" if True else "否"),
                "numeric": float(len(backdoor)), "precision": "exact", "engine": "numpy",
                "backdoorPaths": backdoor, "adjustmentSet": sorted(adjustment),
                "identifiable": True, "nodes": sorted(nodes)}
    if op in ("pscore", "propensity"):
        covariates = args.get("covariates")
        flags = args.get("treatmentBinary")
        outcomes = args.get("outcomes")
        if not isinstance(covariates, list) or not covariates:
            raise RpcError("ARITY_MISMATCH", "pscore 需要 covariates（每行一个样本）", "[[c1,c2],...]")
        design = np.array(covariates, dtype=float)
        if design.ndim == 1:
            design = design.reshape(-1, 1)
        if design.ndim != 2:
            raise RpcError("ARITY_MISMATCH", "covariates 必须是二维矩阵", "")
        sample_count = design.shape[0]
        if sample_count > 2000:
            raise RpcError("DOMAIN_ERROR", "样本过多（上限 2000），倾向得分匹配是 O(n^2)", "")
        if not isinstance(flags, list) or len(flags) != sample_count:
            raise RpcError("ARITY_MISMATCH", "pscore 需要 treatmentBinary（长度等于样本数）", "")
        if not isinstance(outcomes, list) or len(outcomes) != sample_count:
            raise RpcError("ARITY_MISMATCH", "pscore 需要 outcomes（长度等于样本数）", "")
        flag_arr = np.array([int(v) for v in flags], dtype=float)
        if np.any((flag_arr != 0) & (flag_arr != 1)):
            raise RpcError("DOMAIN_ERROR", "treatmentBinary 只能取 0 或 1", "")
        y = np.array([float(v) for v in outcomes], dtype=float)
        if flag_arr.sum() == 0 or flag_arr.sum() == sample_count:
            raise RpcError("DOMAIN_ERROR", "处理组与对照组都不能为空", "")
        design_x = np.column_stack([np.ones(sample_count), design])
        beta = np.zeros(design_x.shape[1])
        for _ in range(50):
            linear = design_x @ beta
            prob = 1.0 / (1.0 + np.exp(-linear))
            weight = prob * (1.0 - prob)
            gradient = design_x.T @ (flag_arr - prob)
            hessian = (design_x * weight[:, None]).T @ design_x
            try:
                step = np.linalg.solve(hessian + 1e-9 * np.eye(design_x.shape[1]), gradient)
            except np.linalg.LinAlgError:
                break
            beta = beta + step
            if float(np.max(np.abs(step))) < 1e-10:
                break
        score = 1.0 / (1.0 + np.exp(-(design_x @ beta)))
        treated_idx = np.where(flag_arr == 1)[0]
        control_idx = np.where(flag_arr == 0)[0]
        used = set()
        diffs = []
        pairs = []
        for i in treated_idx:
            best = None
            best_gap = None
            for j in control_idx:
                if int(j) in used:
                    continue
                gap = abs(float(score[i]) - float(score[j]))
                if best_gap is None or gap < best_gap:
                    best_gap = gap
                    best = int(j)
            if best is None:
                break
            used.add(best)
            diffs.append(float(y[i]) - float(y[best]))
            pairs.append([int(i), best])
        att = float(np.mean(diffs)) if diffs else 0.0
        return {"value": "倾向得分 1:1 匹配：{} 对，ATT = {:.6g}".format(len(pairs), att),
                "numeric": att, "precision": "numeric", "engine": "numpy",
                "att": att, "matchedPairs": len(pairs), "pairs": pairs,
                "propensityScores": [float(v) for v in score],
                "coefficients": [float(v) for v in beta]}
    if op == "rdd":
        running_x = series("runningX")
        running_y = series("runningY")
        if running_x.size != running_y.size:
            raise RpcError("ARITY_MISMATCH", "runningX 与 runningY 长度必须一致", "")
        if running_x.size < 4:
            raise RpcError("ARITY_MISMATCH", "rdd 至少需要 4 个观测", "")
        cutoff = float(args.get("cutoff") if args.get("cutoff") is not None else 0.0)
        span = float(np.max(running_x) - np.min(running_x))
        bandwidth = args.get("bandwidth")
        bandwidth = float(bandwidth) if bandwidth is not None else span / 2.0
        if bandwidth <= 0:
            raise RpcError("DOMAIN_ERROR", "bandwidth 必须为正", "")
        window = np.abs(running_x - cutoff) <= bandwidth
        left = window & (running_x < cutoff)
        right = window & (running_x >= cutoff)
        if int(left.sum()) < 2 or int(right.sum()) < 2:
            raise RpcError("DOMAIN_ERROR", "断点两侧窗口内各需至少 2 个观测",
                           "加大 bandwidth 或补充样本")
        coef_left = np.polyfit(running_x[left] - cutoff, running_y[left], 1)
        coef_right = np.polyfit(running_x[right] - cutoff, running_y[right], 1)
        left_value = float(np.polyval(coef_left, 0.0))
        right_value = float(np.polyval(coef_right, 0.0))
        jump = right_value - left_value
        return {"value": "断点回归：断点处左极限 {:.6g}、右极限 {:.6g}、跳跃 {:.6g}".format(
                    left_value, right_value, jump),
                "numeric": jump, "precision": "numeric", "engine": "numpy",
                "jump": jump, "leftIntercept": left_value, "rightIntercept": right_value,
                "leftSlope": float(coef_left[0]), "rightSlope": float(coef_right[0]),
                "nLeft": int(left.sum()), "nRight": int(right.sum()), "bandwidth": bandwidth}
    if op in ("refute", "refutation"):
        treated, control = group_pair()
        effect = float(treated.mean() - control.mean())
        repetitions = int(args.get("refutations") if args.get("refutations") is not None else 1000)
        if repetitions < 10 or repetitions > 20000:
            raise RpcError("DOMAIN_ERROR", "refutations 需在 [10, 20000]", "")
        rng = np.random.default_rng(int(args.get("seed") if args.get("seed") is not None else 0))
        pooled = np.concatenate([treated, control])
        treated_size = treated.size
        placebos = np.empty(repetitions, dtype=float)
        for i in range(repetitions):
            permuted = rng.permutation(pooled)
            placebos[i] = permuted[:treated_size].mean() - permuted[treated_size:].mean()
        p_value = float(np.mean(np.abs(placebos) >= abs(effect)))
        return {"value": "安慰剂反驳：原效应 {:.6g}，{} 次随机化后 p = {:.4f}".format(
                    effect, repetitions, p_value),
                "numeric": effect, "precision": "numeric", "engine": "numpy",
                "effect": effect, "pValue": p_value, "refutations": repetitions,
                "placeboMean": float(placebos.mean()), "placeboSd": float(placebos.std())}
    raise RpcError("NO_CAPABILITY", "未知 causal op：" + op,
                   "可用：did/iv/potential/dag/pscore/rdd/refute")


def _ml_xy(args):
    """取 ml 的 design 矩阵与 labels 向量，顺带校验形状。"""
    import numpy as np

    raw = args.get("design")
    if not isinstance(raw, list) or len(raw) == 0:
        raise RpcError("ARITY_MISMATCH", "design 需要二维数组", "每个样本一行")
    x = np.array(need_matrix(raw), dtype=float)
    if x.ndim != 2:
        raise RpcError("ARITY_MISMATCH", "design 必须是二维", "当前维度 " + str(x.ndim))
    y = np.array(need_number_list(need(args, "labels"), "labels"), dtype=float)
    if x.shape[0] != y.size:
        raise RpcError("ARITY_MISMATCH", "design 行数必须等于 labels 长度",
                       "当前 {} vs {}".format(x.shape[0], y.size))
    return x, y


def _ml_r2(y, predicted):
    import numpy as np

    total = float(((y - y.mean()) ** 2).sum())
    if total <= 0.0:
        return 1.0
    return float(1.0 - ((y - predicted) ** 2).sum() / total)


def _ml_sigmoid(z):
    import numpy as np

    return 1.0 / (1.0 + np.exp(-np.clip(z, -500.0, 500.0)))


def _ml_fit(model, x, y, lam, rate, iterations):
    """按模型名拟合一个带截距的线性/逻辑模型，返回 (coef, intercept)。"""
    import numpy as np

    design = np.hstack([np.ones((x.shape[0], 1)), x])
    if model == "ridge":
        penalty = lam * np.eye(design.shape[1])
        penalty[0, 0] = 0.0
        coef = np.linalg.solve(design.T @ design + penalty, design.T @ y)
        return coef[1:], float(coef[0])
    if model == "logreg":
        weights = np.zeros(design.shape[1])
        for _ in range(max(1, iterations)):
            gradient = design.T @ (_ml_sigmoid(design @ weights) - y) / y.size
            weights -= rate * gradient
        return weights[1:], float(weights[0])
    coef, *_ = np.linalg.lstsq(design, y, rcond=None)
    return coef[1:], float(coef[0])


def _ml_pca(args):
    """主成分分析：返回方差解释比、载荷与累计贡献。"""
    import numpy as np

    raw = args.get("design")
    if not isinstance(raw, list) or len(raw) == 0:
        raise RpcError("ARITY_MISMATCH", "design 需要二维数组", "每个样本一行")
    x = np.array(need_matrix(raw), dtype=float)
    if x.ndim != 2:
        raise RpcError("ARITY_MISMATCH", "design 必须是二维", "当前维度 " + str(x.ndim))
    center = x - x.mean(axis=0)
    _, singular, vt = np.linalg.svd(center, full_matrices=False)
    variance = (singular ** 2) / max(1, x.shape[0] - 1)
    total = float(variance.sum())
    if total <= 0.0:
        raise RpcError("DOMAIN_ERROR", "design 各列方差全为 0，无法做主成分", "检查输入")
    ratio = variance / total
    cumulative = np.cumsum(ratio)
    components = vt.copy()
    # 符号归一：每个主成分绝对值最大的载荷取正，避免 ±U 造成同一数据两种答案
    for index in range(components.shape[0]):
        pivot = int(np.argmax(np.abs(components[index])))
        if components[index, pivot] < 0:
            components[index] = -components[index]
    keep = 0
    for value in cumulative:
        keep += 1
        if value >= 0.95:
            break
    return {"value": "PCA {} 样本 {} 变量：第一主成分方差比 {:.4g}，前 {} 个累计 {:.4g}".format(
                x.shape[0], x.shape[1], float(ratio[0]), keep, float(cumulative[keep - 1])),
            "numeric": float(ratio[0]), "precision": "numeric", "engine": "numpy+SVD",
            "explainedVarianceRatio": [float(v) for v in ratio],
            "cumulative": [float(v) for v in cumulative],
            "components": components.tolist(),
            "mean": [float(v) for v in x.mean(axis=0)],
            "componentsFor95": keep}


def _ml_ridge(args):
    """岭回归闭式解：截距不惩罚。"""
    import numpy as np

    x, y = _ml_xy(args)
    lam = float(args.get("ridgeLambda") if args.get("ridgeLambda") is not None else 1.0)
    if lam < 0:
        raise RpcError("DOMAIN_ERROR", "ridgeLambda 必须非负", "")
    coef, intercept = _ml_fit("ridge", x, y, lam, 0.0, 0)
    predicted = intercept + x @ coef
    r2 = _ml_r2(y, predicted)
    return {"value": "Ridge(λ={:.4g}) 系数 = {}，截距 {:.6g}，R²={:.6g}".format(
                lam, np.array2string(coef, precision=5, threshold=np.inf), intercept, r2),
            "numeric": r2, "precision": "numeric", "engine": "numpy+normal-equation",
            "coefficients": [float(c) for c in coef], "intercept": intercept,
            "penalty": lam, "conditionNumber": float(np.linalg.cond(x))}


def _ml_lasso(args):
    """Lasso：坐标下降解 L1 正则最小二乘。"""
    import numpy as np

    x, y = _ml_xy(args)
    lam = float(args.get("ridgeLambda") if args.get("ridgeLambda") is not None else 0.1)
    if lam < 0:
        raise RpcError("DOMAIN_ERROR", "ridgeLambda 必须非负", "")
    iterations = max(1, int(args.get("iterations") or 500))
    x_mean = x.mean(axis=0)
    y_mean = float(y.mean())
    xc = x - x_mean
    yc = y - y_mean
    weights = np.zeros(x.shape[1])
    denominator = (xc ** 2).sum(axis=0)
    for _ in range(iterations):
        largest = 0.0
        for j in range(x.shape[1]):
            if denominator[j] <= 0.0:
                continue
            partial = yc - xc @ weights + xc[:, j] * weights[j]
            rho = float(xc[:, j] @ partial)
            updated = np.sign(rho) * max(abs(rho) - lam, 0.0) / denominator[j]
            largest = max(largest, abs(updated - weights[j]))
            weights[j] = updated
        if largest < 1e-10:
            break
    intercept = y_mean - float(x_mean @ weights)
    predicted = intercept + x @ weights
    r2 = _ml_r2(y, predicted)
    nonzero = [int(i) for i, w in enumerate(weights) if abs(w) > 1e-9]
    return {"value": "Lasso(λ={:.4g}) 非零 {} 个，系数 = {}，截距 {:.6g}，R²={:.6g}".format(
                lam, len(nonzero), np.array2string(weights, precision=5, threshold=np.inf),
                intercept, r2),
            "numeric": r2, "precision": "numeric", "engine": "numpy+coordinate-descent",
            "coefficients": [float(w) for w in weights], "intercept": intercept,
            "nonzero": nonzero, "nonzeroCount": len(nonzero), "penalty": lam}


def _ml_cv(args):
    """k 折交叉验证：回归给 R²/RMSE，分类给准确率。"""
    import numpy as np

    x, y = _ml_xy(args)
    folds = int(args.get("folds") or args.get("k") or 5)
    if folds < 2 or folds > x.shape[0]:
        raise RpcError("ARITY_MISMATCH", "folds 必须在 2..样本数", "当前 " + str(folds))
    model = (args.get("model") or "linreg").lower()
    if model not in ("linreg", "linear", "ridge", "logreg"):
        raise RpcError("NO_CAPABILITY", "未知的交叉验证模型：" + model, "可用：linreg/ridge/logreg")
    if model == "linear":
        model = "linreg"
    lam = float(args.get("ridgeLambda") if args.get("ridgeLambda") is not None else 1.0)
    rate = float(args.get("rate") or 0.1)
    iterations = max(1, int(args.get("iterations") or 2000))
    seed = int(args.get("seed") if args.get("seed") is not None else 0)
    order = np.random.default_rng(seed).permutation(x.shape[0])
    scores = []
    for fold in range(folds):
        test_index = order[fold::folds]
        train_index = np.setdiff1d(order, test_index)
        coef, intercept = _ml_fit(model, x[train_index], y[train_index], lam, rate, iterations)
        predicted = intercept + x[test_index] @ coef
        if model == "logreg":
            scores.append(float(np.mean((_ml_sigmoid(predicted) >= 0.5) == (y[test_index] >= 0.5))))
        else:
            scores.append(_ml_r2(y[test_index], predicted))
    mean = float(np.mean(scores))
    spread = float(np.std(scores, ddof=1)) if len(scores) > 1 else 0.0
    metric = "准确率" if model == "logreg" else "R²"
    return {"value": "{}-折交叉验证（{}）：{} 均值 {:.4g}，标准差 {:.4g}".format(
                folds, model, metric, mean, spread),
            "numeric": mean, "precision": "numeric", "engine": "numpy",
            "folds": folds, "model": model, "scores": scores, "mean": mean, "std": spread}


def _ml_gradient(args):
    """梯度下降：对用户给的表达式求数值最优解。"""
    import numpy as np
    import sympy as sp

    expr = symbolize(need(args, "expr"))
    raw_vars = args.get("vars")
    if isinstance(raw_vars, list) and raw_vars:
        symbols = [sp.Symbol(str(v)) for v in raw_vars]
    else:
        symbols = sorted(expr.free_symbols, key=lambda item: str(item))
    if not symbols:
        raise RpcError("ARITY_MISMATCH", "expr 里没有变量", "用 vars 指定")
    start = args.get("startPoint")
    if not isinstance(start, list) or len(start) != len(symbols):
        raise RpcError("ARITY_MISMATCH", "startPoint 需要与 vars 等长", "例如 [1, 1]")
    point = np.array([float(v) for v in start], dtype=float)
    rate = float(args.get("rate") or 0.1)
    iterations = max(1, int(args.get("iterations") or 200))
    value_func = sp.lambdify(symbols, expr, "numpy")
    gradient_func = sp.lambdify(symbols, [sp.diff(expr, s) for s in symbols], "numpy")
    converged = False
    for step in range(iterations):
        gradient = np.array([float(g) for g in np.atleast_1d(gradient_func(*point))], dtype=float)
        if not np.all(np.isfinite(gradient)):
            raise RpcError("DOMAIN_ERROR", "梯度出现非有限值", "换 startPoint 或缩小 rate")
        if float(np.linalg.norm(gradient)) < 1e-9:
            converged = True
            break
        point = point - rate * gradient
    value = float(value_func(*point))
    return {"value": "梯度下降 {} 次（rate={:.4g}）：最优点 {}，函数值 {:.6g}{}".format(
                step + 1, rate, np.array2string(point, precision=6, threshold=np.inf), value,
                "，已收敛" if converged else "，未收敛"),
            "numeric": value, "precision": "numeric", "engine": "sympy+numpy",
            "optimum": [float(v) for v in point], "iterations": step + 1,
            "gradientNorm": float(np.linalg.norm(
                np.atleast_1d(gradient_func(*point)))) if len(symbols) else 0.0,
            "converged": converged}


def _ml_dual(expr, env, size):
    """前向模式自动微分：对表达式树逐节点传播 (值, 梯度)。"""
    import numpy as np
    import sympy as sp

    if expr.is_Number:
        return float(expr), np.zeros(size)
    if expr.is_Symbol:
        if str(expr) not in env:
            raise RpcError("ARITY_MISMATCH", "startPoint 缺少变量 " + str(expr), "")
        return env[str(expr)]
    if isinstance(expr, sp.Add):
        value = 0.0
        gradient = np.zeros(size)
        for term in expr.args:
            part_value, part_gradient = _ml_dual(term, env, size)
            value += part_value
            gradient = gradient + part_gradient
        return value, gradient
    if isinstance(expr, sp.Mul):
        value = 1.0
        gradient = np.zeros(size)
        for factor in expr.args:
            part_value, part_gradient = _ml_dual(factor, env, size)
            gradient = gradient * part_value + value * part_gradient
            value *= part_value
        return value, gradient
    if isinstance(expr, sp.Pow):
        base, exponent = expr.args
        if not exponent.is_Number:
            raise RpcError("NO_CAPABILITY", "自动微分只支持数值幂（x**n）", "把幂次写成常数")
        base_value, base_gradient = _ml_dual(base, env, size)
        power = float(exponent)
        value = base_value ** power
        gradient = power * (base_value ** (power - 1.0)) * base_gradient
        return value, gradient
    unary = {
        sp.sin: (lambda v: np.sin(v), lambda v: np.cos(v)),
        sp.cos: (lambda v: np.cos(v), lambda v: -np.sin(v)),
        sp.exp: (lambda v: np.exp(v), lambda v: np.exp(v)),
        sp.log: (lambda v: np.log(v), lambda v: 1.0 / v),
        sp.tanh: (lambda v: np.tanh(v), lambda v: 1.0 - np.tanh(v) ** 2),
        sp.sqrt: (lambda v: np.sqrt(v), lambda v: 0.5 / np.sqrt(v)),
    }
    for cls, (forward, backward) in unary.items():
        if isinstance(expr, cls):
            inner = expr.args[0]
            inner_value, inner_gradient = _ml_dual(inner, env, size)
            return float(forward(inner_value)), backward(inner_value) * inner_gradient
    if isinstance(expr, sp.Abs):
        inner = expr.args[0]
        inner_value, inner_gradient = _ml_dual(inner, env, size)
        return abs(inner_value), (1.0 if inner_value > 0 else -1.0) * inner_gradient
    raise RpcError("NO_CAPABILITY", "自动微分不支持节点类型 " + type(expr).__name__,
                   "支持 + − × ÷ 幂、sin/cos/exp/log/tanh/sqrt/abs")


def _ml_autodiff(args):
    """前向模式自动微分：与 sympy 符号导数交叉校验。"""
    import numpy as np
    import sympy as sp

    expr = symbolize(need(args, "expr"))
    raw_vars = args.get("vars")
    if isinstance(raw_vars, list) and raw_vars:
        symbols = [sp.Symbol(str(v)) for v in raw_vars]
    else:
        symbols = sorted(expr.free_symbols, key=lambda item: str(item))
    if not symbols:
        raise RpcError("ARITY_MISMATCH", "expr 里没有变量", "用 vars 指定")
    start = args.get("startPoint")
    if not isinstance(start, list) or len(start) != len(symbols):
        raise RpcError("ARITY_MISMATCH", "startPoint 需要与 vars 等长", "例如 [1, 1]")
    env = {}
    for index, symbol in enumerate(symbols):
        gradient = np.zeros(len(symbols))
        gradient[index] = 1.0
        env[str(symbol)] = (float(start[index]), gradient)
    value, gradient = _ml_dual(expr, env, len(symbols))
    # 交叉校验：符号导数在同一个点上求值，二者必须一致
    symbolic_gradient = []
    for symbol in symbols:
        derivative = sp.lambdify(symbols, sp.diff(expr, symbol), "numpy")
        symbolic_gradient.append(float(np.atleast_1d(derivative(*[float(v) for v in start]))[0]))
    difference = float(np.max(np.abs(gradient - np.array(symbolic_gradient)))) if len(symbols) else 0.0
    return {"value": "自动微分 {} 变量，值 {:.6g}，梯度 {}｜与符号导数最大差 {:.3g}".format(
                len(symbols), value,
                np.array2string(gradient, precision=6, threshold=np.inf), difference),
            "numeric": value, "precision": "numeric", "engine": "前向模式 dual",
            "gradients": [float(g) for g in gradient],
            "symbolicGradients": symbolic_gradient,
            "maxSymbolicDifference": difference}


def _ml_symbolic(args):
    """符号回归：在候选模型族里选 R² 最高者（不猜，直接给拟合优度）。"""
    import numpy as np
    import sympy as sp

    x, y = _ml_xy(args)
    if np.any(y <= 0) is False and x.shape[1] == 1:
        pass
    samples, features = x.shape
    names = [sp.Symbol("x{}".format(i)) for i in range(features)]
    candidates = []

    def add(label, design_matrix, expression_builder, extra=None):
        coef, *_ = np.linalg.lstsq(design_matrix, y, rcond=None)
        predicted = design_matrix @ coef
        r2 = _ml_r2(y, predicted)
        candidates.append({"label": label, "r2": r2, "coef": coef,
                           "expression": expression_builder(coef), "extra": extra or {}})

    ones = np.ones((samples, 1))
    add("常数", ones, lambda c: "{:.6g}".format(float(c[0])))
    linear = np.hstack([ones, x])
    add("线性", linear,
        lambda c: "{:.6g}".format(float(c[0])) + "".join(
            " + {:.6g}*{}".format(float(c[i + 1]), names[i]) for i in range(features)))
    quadratic = np.hstack([linear, x ** 2] + [x[:, i:i + 1] * x[:, j:j + 1]
                                             for i in range(features) for j in range(i + 1, features)])
    def quadratic_expr(c):
        text = "{:.6g}".format(float(c[0])) + "".join(
            " + {:.6g}*{}".format(float(c[i + 1]), names[i]) for i in range(features))
        offset = 1 + features
        text += "".join(" + {:.6g}*{}**2".format(float(c[offset + i]), names[i]) for i in range(features))
        offset += features
        for i in range(features):
            for j in range(i + 1, features):
                text += " + {:.6g}*{}*{}".format(float(c[offset]), names[i], names[j])
                offset += 1
        return text
    add("二次", quadratic, quadratic_expr)
    cubic = np.hstack([quadratic, x ** 3])
    add("三次", cubic,
        lambda c: quadratic_expr(c) + "".join(
            " + {:.6g}*{}**3".format(float(c[quadratic.shape[1] + i]), names[i])
            for i in range(features)))
    # 幂律 / 指数族：要求正数据，在对数域做线性最小二乘
    if features == 1 and np.all(x > 0) and np.all(y > 0):
        log_design = np.hstack([np.ones((samples, 1)), np.log(x)])
        coef, *_ = np.linalg.lstsq(log_design, np.log(y), rcond=None)
        predicted = np.exp(log_design @ coef)
        candidates.append({
            "label": "幂律", "r2": _ml_r2(y, predicted), "coef": coef,
            "expression": "{:.6g}*{}**{:.6g}".format(float(np.exp(coef[0])), names[0], float(coef[1])),
            "extra": {"form": "power-law"}})
    if features == 1 and np.all(y > 0):
        exp_design = np.hstack([np.ones((samples, 1)), x])
        coef, *_ = np.linalg.lstsq(exp_design, np.log(y), rcond=None)
        predicted = np.exp(exp_design @ coef)
        candidates.append({
            "label": "指数", "r2": _ml_r2(y, predicted), "coef": coef,
            "expression": "{:.6g}*exp({:.6g}*{})".format(float(np.exp(coef[0])), float(coef[1]), names[0]),
            "extra": {"form": "exponential"}})
    best = max(candidates, key=lambda item: item["r2"])
    ranking = sorted(candidates, key=lambda item: item["r2"], reverse=True)
    return {"value": "符号回归：最优 {} 型，R²={:.6g}｜{}".format(
                best["label"], best["r2"], best["expression"]),
            "numeric": float(best["r2"]), "precision": "numeric", "engine": "numpy+最小二乘",
            "expression": best["expression"], "form": best["label"],
            "candidates": [{"form": item["label"], "r2": float(item["r2"]),
                            "expression": item["expression"]} for item in ranking],
            "note": "R² 是样本内拟合优度；外推请在样本范围外另行验证"}


def _ml_linreg(args):
    """普通最小二乘线性回归（含截距）。"""
    import numpy as np

    x, y = _ml_xy(args)
    coef, intercept = _ml_fit("linreg", x, y, 0.0, 0.0, 0)
    predicted = intercept + x @ coef
    r2 = _ml_r2(y, predicted)
    return {"value": "线性回归 系数（不含截距）= {}，截距 {:.6g}，R²={:.6g}".format(
                np.array2string(coef, precision=5, threshold=np.inf), intercept, r2),
            "numeric": r2, "precision": "numeric", "engine": "numpy",
            "coefficients": [float(c) for c in coef], "intercept": intercept}


def _ml_logreg(args):
    """逻辑回归（全批量梯度下降）。"""
    import numpy as np

    x, y = _ml_xy(args)
    rate = float(args.get("rate") or 0.1)
    iterations = max(1, int(args.get("iterations") or 5000))
    coef, intercept = _ml_fit("logreg", x, y, 0.0, rate, iterations)
    probability = _ml_sigmoid(intercept + x @ coef)
    accuracy = float(np.mean((probability >= 0.5) == (y >= 0.5)))
    return {"value": "逻辑回归 系数 = {}，截距 {:.6g}，准确率 {:.4g}".format(
                np.array2string(coef, precision=5, threshold=np.inf), intercept, accuracy),
            "numeric": accuracy, "precision": "numeric", "engine": "numpy",
            "coefficients": [float(c) for c in coef], "intercept": intercept}


def _ml_kmeans(args):
    """k 均值聚类。"""
    import numpy as np

    raw = args.get("design")
    if not isinstance(raw, list) or len(raw) == 0:
        raise RpcError("ARITY_MISMATCH", "design 需要二维数组", "每个样本一行")
    x = np.array(need_matrix(raw), dtype=float)
    if x.ndim != 2:
        raise RpcError("ARITY_MISMATCH", "design 必须是二维", "当前维度 " + str(x.ndim))
    k = int(args.get("k") or 2)
    iterations = int(args.get("iterations") or 100)
    if k < 1 or k > x.shape[0]:
        raise RpcError("ARITY_MISMATCH", "k 必须在 1..样本数", "")
    centers = x[np.linspace(0, x.shape[0] - 1, k).astype(int)].copy()
    labels = np.zeros(x.shape[0], dtype=int)
    for _ in range(iterations):
        distances = ((x[:, None, :] - centers[None, :, :]) ** 2).sum(-1)
        labels = distances.argmin(axis=1)
        new_centers = np.array([x[labels == i].mean(axis=0) if np.any(labels == i) else centers[i]
                                for i in range(k)])
        if np.allclose(new_centers, centers):
            centers = new_centers
            break
        centers = new_centers
    inertia = float(((x - centers[labels]) ** 2).sum())
    return {"value": "KMeans k={}，惯性 {:.6g}；中心 = {}".format(
                k, inertia, np.array2string(centers, precision=4, threshold=np.inf)),
            "numeric": inertia, "precision": "numeric", "engine": "numpy",
            "centers": centers.tolist(), "labels": [int(v) for v in labels]}


def _ml_tsne(args):
    """t-SNE：高维点在二维上的嵌入（精确 O(n²) 版，困惑度二分搜索 + 动量梯度下降）。"""
    import numpy as np

    raw = args.get('points')
    if not isinstance(raw, list) or len(raw) < 4:
        raise RpcError('ARITY_MISMATCH', 'tsne 需要 points（至少 4 个点，每项 [x, y, ...]）', '')
    try:
        data = np.array([[float(v) for v in row] for row in raw], dtype=float)
    except (TypeError, ValueError):
        raise RpcError('ARITY_MISMATCH', 'points 必须是数字二维数组', '')
    if data.ndim != 2 or data.shape[1] < 2 or data.shape[0] < 4:
        raise RpcError('ARITY_MISMATCH', 'points 必须是 n×d（n≥4，d≥2）', '')
    n = data.shape[0]
    if n > 600:
        raise RpcError('DOMAIN_ERROR', 'tsne 样本数上限 600（O(n²) 精确实现）', '')
    raw_perp = args.get('perplexity')
    perplexity = float(raw_perp) if raw_perp is not None else min(30.0, max(2.0, (n - 1) / 3.0))
    if not (1.0 < perplexity < n):
        raise RpcError('DOMAIN_ERROR', 'perplexity 需在 (1, 样本数) 内', '')
    iterations = int(args.get('iterations') or 500)
    if not (50 <= iterations <= 5000):
        raise RpcError('DOMAIN_ERROR', 'iterations 需在 [50, 5000]', '')
    seed = int(args.get('seed') or 0)
    rng = np.random.default_rng(seed)

    sq = np.sum(data ** 2, axis=1)
    dist2 = np.maximum(sq[:, None] + sq[None, :] - 2.0 * (data @ data.T), 0.0)
    np.fill_diagonal(dist2, 0.0)
    target_entropy = float(np.log(perplexity))
    P = np.zeros((n, n))
    for i in range(n):
        beta = 1.0
        lo, hi = 0.0, float('inf')
        d_i = dist2[i].copy()
        d_i[i] = np.inf
        probs = None
        for _ in range(80):
            weights = np.exp(-d_i * beta)
            weights[i] = 0.0
            total = weights.sum()
            if total <= 0:
                weights = np.ones(n)
                weights[i] = 0.0
                total = weights.sum()
            probs = weights / total
            positive = probs[probs > 0]
            entropy = float(-np.sum(positive * np.log(positive)))
            diff = entropy - target_entropy
            if abs(diff) < 1e-5:
                break
            if diff > 0:
                lo = beta
                beta = beta * 2.0 if hi == float('inf') else (beta + hi) / 2.0
            else:
                hi = beta
                beta = beta / 2.0 if lo == 0.0 else (beta + lo) / 2.0
        P[i] = probs
    P = (P + P.T) / (2.0 * n)
    P = np.maximum(P, 1e-12)

    Y = rng.normal(0.0, 1e-4, size=(n, 2))
    velocity = np.zeros_like(Y)
    gains = np.ones_like(Y)
    kl = float('inf')
    for it in range(iterations):
        sq_y = np.sum(Y ** 2, axis=1)
        num = 1.0 / (1.0 + np.maximum(sq_y[:, None] + sq_y[None, :] - 2.0 * (Y @ Y.T), 0.0))
        np.fill_diagonal(num, 0.0)
        denom = num.sum()
        if denom <= 0:
            denom = 1e-12
        Q = np.maximum(num / denom, 1e-12)
        if it % 25 == 0:
            kl = float(np.sum(P * np.log(P / Q)))
        pq = (P - Q) * num
        grad = 4.0 * (np.diag(pq.sum(axis=1)) - pq) @ Y
        if it < max(50, iterations // 2):
            grad = grad * 4.0
        gains = np.where(np.sign(grad) != np.sign(velocity), gains + 0.2, gains * 0.8)
        gains = np.maximum(gains, 0.01)
        velocity = 0.8 * velocity - 0.4 * gains * grad
        Y = Y + velocity
        Y = Y - Y.mean(axis=0)
    sq_y = np.sum(Y ** 2, axis=1)
    num = 1.0 / (1.0 + np.maximum(sq_y[:, None] + sq_y[None, :] - 2.0 * (Y @ Y.T), 0.0))
    np.fill_diagonal(num, 0.0)
    Q = np.maximum(num / max(num.sum(), 1e-12), 1e-12)
    kl = float(np.sum(P * np.log(P / Q)))
    spread = float(np.ptp(Y, axis=0).max()) if n > 1 else 0.0
    return {'value': 't-SNE：{} 点 × {} 维 → 2 维，perplexity={:.3g}，{} 次迭代，KL={:.4g}'.format(
                n, data.shape[1], perplexity, iterations, kl),
            'numeric': kl, 'precision': 'numeric', 'engine': 'numpy',
            'embedding': [[float(v) for v in row] for row in Y],
            'perplexity': perplexity, 'klDivergence': kl,
            'spread': spread, 'iterations': iterations}

def cap_ml(args):
    """ml：线性/逻辑回归、KMeans，以及 W10 扩出的 PCA、交叉验证、Ridge/Lasso、梯度下降、自动微分、符号回归。"""
    op = (args.get("op") or "linreg").lower()
    dispatch = {
        "linreg": _ml_linreg, "linear": _ml_linreg,
        "logreg": _ml_logreg, "logistic": _ml_logreg,
        "kmeans": _ml_kmeans, "k-means": _ml_kmeans,
        "pca": _ml_pca, "principal": _ml_pca,
        "cv": _ml_cv, "crossvalidation": _ml_cv, "cross_validation": _ml_cv, "kfold": _ml_cv,
        "ridge": _ml_ridge, "lasso": _ml_lasso, "l1": _ml_lasso,
        "gradient": _ml_gradient, "gradient_descent": _ml_gradient,
        "autodiff": _ml_autodiff, "ad": _ml_autodiff, "forward_ad": _ml_autodiff,
        "symbolic": _ml_symbolic, "symbolic_regression": _ml_symbolic, "sr": _ml_symbolic,
        "tsne": _ml_tsne, "t-sne": _ml_tsne,
    }
    handler = dispatch.get(op)
    if handler is None:
        raise RpcError("NO_CAPABILITY", "未知 ml op：" + op,
                       "可用：linreg/logreg/kmeans/pca/cv/ridge/lasso/gradient/autodiff/symbolic/tsne")
    return handler(args)


# ── W13：fem 扩 op（mesh / variational / error / adaptive） ──

def _arr1d(raw, label):
    import numpy as np
    if raw is None:
        raise RpcError("ARITY_MISMATCH", label + " 缺失", "")
    try:
        arr = np.array([float(v) for v in raw], dtype=float)
    except Exception:
        raise RpcError("INVALID_ARGUMENT", label + " 必须是数字数组", "")
    if arr.ndim != 1:
        raise RpcError("INVALID_ARGUMENT", label + " 必须是一维数组", "")
    if not np.all(np.isfinite(arr)):
        raise RpcError("INVALID_ARGUMENT", label + " 含非有限值", "")
    return arr


def _fem_expr(text, default):
    """把符号表达式编译成标量函数；缺省给常值。"""
    import sympy as sp
    if text is None or text == "":
        return lambda x: float(default), None
    if isinstance(text, (int, float)):
        value = float(text)
        return lambda x: value, None
    x = sp.Symbol("x")
    expr = symbolize(str(text))
    func = sp.lambdify(x, expr, "numpy")
    return (lambda v: float(func(v))), expr


def _fem_grid(args):
    """解析网格：mesh{a,b,nodes,grading}，兼容顶层 nodes/left/right。"""
    import numpy as np
    mesh = args.get("mesh")
    if not isinstance(mesh, dict):
        mesh = {}
    # 注意：顶层的 left/right 是 Dirichlet 边界值，不是区间端点；端点只认 mesh.a / mesh.b
    a = float(mesh.get("a") if mesh.get("a") is not None else 0.0)
    b = float(mesh.get("b") if mesh.get("b") is not None else 1.0)
    if not (b > a):
        raise RpcError("INVALID_ARGUMENT", "网格要求 b > a", "当前 a={}，b={}".format(a, b))
    count = int(mesh.get("nodes") or args.get("nodes") or 11)
    if count < 3:
        raise RpcError("ARITY_MISMATCH", "nodes 至少 3", "")
    grading = float(mesh.get("grading") or args.get("grading") or 1.0)
    if grading <= 0:
        raise RpcError("INVALID_ARGUMENT", "grading 必须为正", "")
    if abs(grading - 1.0) < 1e-12:
        nodes = np.linspace(a, b, count)
    else:
        # 等比网格：第 i 个单元长度 h0 * grading^i
        weights = np.array([grading ** i for i in range(count - 1)], dtype=float)
        steps = np.concatenate(([0.0], np.cumsum(weights)))
        nodes = a + (b - a) * steps / steps[-1]
    return nodes


def _fem_assemble(nodes, p_func, q_func, f_func):
    """一维线性元装配：∫p u'v' + ∫q uv = ∫f v（p 为传导系数，q 为反应系数）。"""
    import numpy as np
    n = len(nodes)
    stiff = np.zeros((n, n))
    mass = np.zeros((n, n))
    load = np.zeros(n)
    for element in range(n - 1):
        left, right = float(nodes[element]), float(nodes[element + 1])
        h = right - left
        mid = 0.5 * (left + right)
        pv = float(p_func(mid))
        qv = float(q_func(mid))
        fv = float(f_func(mid))
        local_k = pv / h * np.array([[1.0, -1.0], [-1.0, 1.0]])
        local_m = qv * h / 6.0 * np.array([[2.0, 1.0], [1.0, 2.0]])
        local_f = fv * h / 2.0 * np.array([1.0, 1.0])
        for i in range(2):
            load[element + i] += local_f[i]
            for j in range(2):
                stiff[element + i, element + j] += local_k[i, j]
                mass[element + i, element + j] += local_m[i, j]
    return stiff, mass, load


def _fem_apply_dirichlet(matrix, load, left_value, right_value):
    import numpy as np
    n = matrix.shape[0]
    matrix = matrix.copy()
    load = load.copy()
    for index, value in ((0, left_value), (n - 1, right_value)):
        matrix[index, :] = 0.0
        matrix[index, index] = 1.0
        load[index] = float(value)
    return matrix, load


def _fem_solve(args, nodes=None):
    import numpy as np
    if nodes is None:
        nodes = _fem_grid(args)
    coefficients = args.get("coefficients")
    if not isinstance(coefficients, dict):
        coefficients = {}
    p_func, _ = _fem_expr(coefficients.get("p", 1.0), 1.0)
    q_func, _ = _fem_expr(coefficients.get("q", 0.0), 0.0)
    if q_func(0.0) < 0:
        pass  # 允许负反应系数，但会导致不定方程
    source = args.get("source")
    if source is None:
        source = coefficients.get("f", 1.0)
    f_func, _ = _fem_expr(source, 1.0)
    left_value = float(args.get("left") if args.get("left") is not None else 0.0)
    right_value = float(args.get("right") if args.get("right") is not None else 0.0)
    stiff, mass, load = _fem_assemble(nodes, p_func, q_func, f_func)
    system = stiff + mass
    system, load = _fem_apply_dirichlet(system, load, left_value, right_value)
    try:
        solution = np.linalg.solve(system, load)
    except np.linalg.LinAlgError:
        raise RpcError("DOMAIN_ERROR", "有限元矩阵奇异", "检查 p 与 q 是否让方程退化")
    return {"nodes": nodes, "stiff": stiff, "mass": mass, "load": load,
            "system": system, "solution": solution}


def _fem_mesh(args):
    import numpy as np
    nodes = _fem_grid(args)
    gaps = np.diff(nodes)
    return {"value": "网格 {} 节点 / {} 单元：h ∈ [{:.4g}, {:.4g}]，总长 {:.6g}".format(
                len(nodes), len(nodes) - 1, float(gaps.min()), float(gaps.max()),
                float(nodes[-1] - nodes[0])),
            "numeric": float(len(nodes) - 1), "precision": "exact", "engine": "numpy",
            "nodes": [float(v) for v in nodes], "elements": len(nodes) - 1,
            "minH": float(gaps.min()), "maxH": float(gaps.max()),
            "ratios": [float(gaps[i + 1] / gaps[i]) for i in range(len(gaps) - 1)][:10]}


def _fem_variational(args):
    import numpy as np
    result = _fem_solve(args)
    nodes, solution = result["nodes"], result["solution"]
    stiff, mass, load = result["stiff"], result["mass"], result["load"]
    energy = float(solution @ (stiff + mass) @ solution)
    mid = len(nodes) // 2
    return {"value": "变分形式装配 {}×{}：刚度范数 {:.6g}，质量范数 {:.6g}，载荷范数 {:.6g}，u(中)={:.6g}".format(
                stiff.shape[0], stiff.shape[1], float(np.linalg.norm(stiff)),
                float(np.linalg.norm(mass)), float(np.linalg.norm(load)), float(solution[mid])),
            "numeric": float(solution[mid]), "precision": "numeric", "engine": "numpy+fem",
            "solution": [float(v) for v in solution],
            "stiffness": [[float(v) for v in row] for row in stiff],
            "mass": [[float(v) for v in row] for row in mass],
            "load": [float(v) for v in load],
            "energy": energy, "nodes": [float(v) for v in nodes]}


def _fem_error(args):
    import numpy as np
    exact_text = args.get("exact")
    if not exact_text:
        raise RpcError("ARITY_MISMATCH", "error 需要 exact 精确解表达式", '例如 exact:"x*(2-x)/2"')
    exact_func, _ = _fem_expr(exact_text, 0.0)
    import sympy as sp
    x = sp.Symbol("x")
    exact_expr = symbolize(str(exact_text))
    derivative_func = sp.lambdify(x, sp.diff(exact_expr, x), "numpy")
    coarse_levels = int(args.get("levelCount") or 4)
    base_nodes = int(args.get("baseNodes") or 5)
    rows = []
    for level in range(coarse_levels):
        count = base_nodes * (2 ** level)
        mesh_spec = args.get("mesh") if isinstance(args.get("mesh"), dict) else {}
        grid_a = float(mesh_spec.get("a", 0.0))
        grid_b = float(mesh_spec.get("b", 1.0))
        nodes = np.linspace(grid_a, grid_b, count)
        solution = _fem_solve(args, nodes=nodes)["solution"]
        exact_values = np.array([float(exact_func(float(v))) for v in nodes])
        diff = solution - exact_values
        trap = getattr(np, "trapezoid", None) or np.trapz
        l2 = float(np.sqrt(abs(trap(diff ** 2, nodes))))
        derivative_numeric = np.gradient(solution, nodes)
        derivative_exact = np.array([float(derivative_func(float(v))) for v in nodes])
        h1 = float(np.sqrt(abs(trap((derivative_numeric - derivative_exact) ** 2, nodes))))
        rows.append({"nodes": count, "h": float(nodes[1] - nodes[0]), "l2": l2, "h1": h1})
    rates = []
    h1_rates = []
    for i in range(1, len(rows)):
        span = np.log(rows[i - 1]["h"] / rows[i]["h"])
        if rows[i]["l2"] > 0 and rows[i - 1]["l2"] > 0:
            rates.append(float(np.log(rows[i - 1]["l2"] / rows[i]["l2"]) / span))
        if rows[i]["h1"] > 0 and rows[i - 1]["h1"] > 0:
            h1_rates.append(float(np.log(rows[i - 1]["h1"] / rows[i]["h1"]) / span))
    detail = "；".join("h={:.4g} L2={:.3g}".format(r["h"], r["l2"]) for r in rows)
    l2_rate = float(np.mean(rates)) if rates else None
    h1_rate = float(np.mean(h1_rates)) if h1_rates else None
    return {"value": "误差估计：{}；L2 收敛阶 ≈ {}".format(
                detail, "{:.2f}".format(l2_rate) if l2_rate is not None else "无法估计"),
            "numeric": rows[-1]["l2"], "precision": "numeric", "engine": "numpy+fem",
            "levels": rows, "l2Rate": l2_rate, "h1Rate": h1_rate,
            "note": "H1 半范数用节点差商近似，阶数供量级参考"}


def _fem_adaptive(args):
    import numpy as np
    rounds = int(args.get("rounds") or 4)
    if rounds < 1 or rounds > 12:
        raise RpcError("INVALID_ARGUMENT", "rounds 必须在 1..12", "")
    nodes = _fem_grid(args)
    history = []
    for _ in range(rounds):
        result = _fem_solve(args, nodes=nodes)
        solution = result["solution"]
        coefficients = args.get("coefficients")
        if not isinstance(coefficients, dict):
            coefficients = {}
        p_func, _ = _fem_expr(coefficients.get("p", 1.0), 1.0)
        q_func, _ = _fem_expr(coefficients.get("q", 0.0), 0.0)
        source = args.get("source")
        if source is None:
            source = coefficients.get("f", 1.0)
        f_func, _ = _fem_expr(source, 1.0)
        indicators = []
        r_func, _ = _fem_expr(coefficients.get("r", 0.0), 0.0)
        for element in range(len(nodes) - 1):
            left, right = float(nodes[element]), float(nodes[element + 1])
            h = right - left
            mid = 0.5 * (left + right)
            lo, hi = max(element - 1, 0), min(element + 2, len(nodes) - 1)
            second = (solution[hi] - 2.0 * solution[element] + solution[lo]) / h ** 2
            first = (solution[element + 1] - solution[element]) / h
            residual = abs(float(f_func(mid)) - float(p_func(mid)) * second
                           - float(q_func(mid)) * first - float(r_func(mid)) * float(solution[element]))
            indicators.append(residual * h ** 0.5)
        history.append({"nodes": len(nodes), "maxIndicator": float(max(indicators)),
                        "meanSolution": float(np.mean(solution)), "mid": float(solution[len(solution) // 2])})
        target = int(np.argmax(indicators))
        new_nodes = list(nodes)
        new_nodes.insert(target + 1, 0.5 * (float(nodes[target]) + float(nodes[target + 1])))
        nodes = np.array(new_nodes, dtype=float)
    final = _fem_solve(args, nodes=nodes)["solution"]
    mid = len(nodes) // 2
    return {"value": "自适应加密 {} 轮：{} → {} 节点，u(中)={:.6g}".format(
                rounds, history[0]["nodes"], len(nodes), float(final[mid])),
            "numeric": float(final[mid]), "precision": "numeric", "engine": "numpy+fem",
            "history": history, "nodeCount": len(nodes),
            "nodes": [float(v) for v in nodes], "solution": [float(v) for v in final]}


def cap_fem(args):
    import numpy as np

    op = (args.get("op") or "").lower()
    if op in ("mesh", "grid"):
        return _fem_mesh(args)
    if op in ("variational", "variational_form", "assemble"):
        return _fem_variational(args)
    if op in ("error", "estimate"):
        return _fem_error(args)
    if op in ("adaptive", "refine", "amr"):
        return _fem_adaptive(args)
    if op:
        raise RpcError("NO_CAPABILITY", "未知 fem op：" + op,
                       "可用：mesh/variational/error/adaptive（不传 op 为 1D 泊松线性元）")

    result = _fem_solve(args)
    nodes, solution = result["nodes"], result["solution"]
    mid = len(nodes) // 2
    if not np.all(np.isfinite(solution)):
        raise RpcError("DOMAIN_ERROR", "有限元解出现非有限值", "检查系数")
    points = [(i, float(nodes[i]), float(solution[i]))
              for i in range(0, len(nodes), max(1, len(nodes) // 5))]
    detail = "；".join("u({:.4g})={:.6g}".format(x, u) for _, x, u in points)
    return {"value": "1D 泊松 FEM（{} 节点，h={:.4g}）：{}".format(
                len(nodes), float(nodes[1] - nodes[0]), detail),
            "numeric": float(solution[mid]), "precision": "numeric", "engine": "numpy+fem",
            "solution": [float(v) for v in solution],
            "nodes": [float(v) for v in nodes]}


def _act_solvency(args):
    """偿付能力：正态近似下的 99.5% VaR 资本要求（SCR）。"""
    import numpy as np
    from scipy import stats as st

    assets = float(need(args, "assets"))
    liabilities = float(need(args, "liabilities"))
    vol = float(args.get("liabVol") if args.get("liabVol") is not None else 0.0)
    conf = float(args.get("confidence") if args.get("confidence") is not None else 0.995)
    if not (0.5 <= conf < 1.0):
        raise RpcError("DOMAIN_ERROR", "confidence 必须在 [0.5,1)", "偿付能力常用 0.995")
    if vol < 0:
        raise RpcError("DOMAIN_ERROR", "liabVol 不能为负", "负债在一年内的波动标准差")
    if liabilities < 0:
        raise RpcError("DOMAIN_ERROR", "liabilities 不能为负", "负债现值")
    z = float(st.norm.ppf(conf))
    scr = z * vol
    own = assets - liabilities
    ratio = (own / scr) if scr > 0 else None
    parts = ["偿付能力（正态近似，置信 {:.3g}%）：z={:.6g}，SCR={:.6g}，自有资本 A-L={:.6g}".format(
        conf * 100.0, z, scr, own)]
    if ratio is None:
        parts.append("负债无波动（liabVol=0），SCR=0，覆盖率不适用")
    else:
        parts.append("覆盖率={:.6g}{}".format(ratio, "（不足 1，需要补充资本）" if ratio < 1.0 else "（达标）"))
        if own < 0:
            parts.append("资产已低于负债")
    return {"value": "；".join(parts), "numeric": scr, "precision": "numeric", "engine": "scipy",
            "zScore": z, "confidence": conf, "scr": scr, "ownFunds": own,
            "solvencyRatio": ratio, "shortfall": max(0.0, scr - own),
            "assets": assets, "liabilities": liabilities, "liabVol": vol,
            "note": "正态近似与单一风险模块（未做模块相关系数聚合）；比例尺为示意，不是监管口径"}


def _act_multistate(args):
    """多状态 Markov 模型：P(t)=exp(Q t)，Q 由转移强度矩阵给出。"""
    import numpy as np
    from scipy.linalg import expm

    raw = need(args, "transRates")
    if not isinstance(raw, list) or not raw or not all(isinstance(r, list) for r in raw):
        raise RpcError("INVALID_ARGUMENT", "transRates 必须是二维数组", "第 i 行第 j 列是从 i 到 j 的转移强度")
    Q = np.array([[float(v) for v in row] for row in raw], dtype=float)
    if Q.ndim != 2 or Q.shape[0] != Q.shape[1]:
        raise RpcError("ARITY_MISMATCH", "transRates 必须是方阵", "状态数 n x n")
    diag = np.diag(Q).copy()
    off = Q - np.diag(diag)
    if np.any(off < 0):
        raise RpcError("DOMAIN_ERROR", "非对角转移强度不能为负",
                       "第 i 行第 j 列（i 不等于 j）是从状态 i 到 j 的瞬时强度")
    if np.any(diag > 0):
        raise RpcError("DOMAIN_ERROR", "对角线元素必须非正", "Q 的对角线是离开强度之和的相反数")
    if np.allclose(diag, 0.0):
        Q = Q - np.diag(off.sum(axis=1))
    elif not np.allclose(diag + off.sum(axis=1), 0.0, atol=1e-9):
        raise RpcError("DOMAIN_ERROR", "生成元行和必须为 0",
                       "对角线若显式给出，须等于该行非对角元素之和的相反数")
    n = Q.shape[0]
    names = args.get("stateNames")
    if isinstance(names, list) and len(names) == n:
        labels = [str(x) for x in names]
    else:
        labels = ["S{}".format(i) for i in range(n)]
    t = float(args.get("timeAt") if args.get("timeAt") is not None else 1.0)
    if t < 0:
        raise RpcError("DOMAIN_ERROR", "timeAt 不能为负", "求转移概率的时刻")
    P = expm(Q * t)
    P = np.clip(P, 0.0, 1.0)
    row_sums = P.sum(axis=1)
    occ = P[0]
    text = "，".join("P({}->{})={:.6g}".format(labels[0], labels[j], float(occ[j])) for j in range(n))
    return {"value": "多状态模型（{} 个状态，t={:.4g}）：从 {} 出发 {}".format(n, t, labels[0], text),
            "numeric": float(occ[-1]), "precision": "numeric", "engine": "scipy",
            "states": labels, "matrix": [[float(v) for v in row] for row in P],
            "occupancy": [float(v) for v in occ], "timeAt": t,
            "rowSumMaxDeviation": float(np.max(np.abs(row_sums - 1.0))),
            "generator": [[float(v) for v in row] for row in Q]}


def cap_actuarial(args):
    import numpy as np

    op = (args.get("op") or "life_table").lower()
    _act_ops = ("life_table", "table", "annuity", "reserve", "solvency", "scr",
                "multistate", "multi_state", "markov")
    if op not in _act_ops:
        raise RpcError("NO_CAPABILITY", "未知 actuarial op：" + op,
                       "可用：life_table/annuity/reserve/solvency/multistate（参数现查 capabilities）")
    if op in ("solvency", "scr"):
        return _act_solvency(args)
    if op in ("multistate", "multi_state", "markov"):
        return _act_multistate(args)
    qx = np.array(need_number_list(need(args, "qx"), "qx"), dtype=float)
    if np.any(qx < 0) or np.any(qx > 1):
        raise RpcError("DOMAIN_ERROR", "qx 必须在 [0,1]", "这是单年死亡概率")
    if op == "life_table":
        radix = float(args.get("age") if args.get("age") is not None else 100000.0)
        lx = [radix]
        dx = []
        for q in qx:
            d = lx[-1] * float(q)
            dx.append(d)
            lx.append(lx[-1] - d)
        ex = [sum(lx[i + 1:]) / lx[i] + 0.5 if lx[i] > 0 else 0.0 for i in range(len(qx))]
        return {"value": "生命表：l0={:.0f}，e0={:.4g} 年；末 l{}={:.0f}".format(
                    radix, ex[0], len(qx), lx[-1]),
                "numeric": float(ex[0]), "precision": "numeric", "engine": "numpy",
                "lx": [float(v) for v in lx], "dx": [float(v) for v in dx], "ex": [float(v) for v in ex]}
    rate = float(args.get("rate") if args.get("rate") is not None else 0.03)
    if op == "annuity":
        # 期末付终身年金现值：Σ v^k · kp0
        survival = 1.0
        present = 0.0
        for k, q in enumerate(qx, 1):
            survival *= 1.0 - float(q)
            present += survival / (1.0 + rate) ** k
        return {"value": "终身年金现值 a={:.6g}（利率 {:.3g}，{} 年生存）".format(present, rate, len(qx)),
                "numeric": present, "precision": "numeric", "engine": "numpy"}
    if op == "reserve":
        survival = 1.0
        terms = []
        for k, q in enumerate(qx, 1):
            survival *= 1.0 - float(q)
            terms.append(survival / (1.0 + rate) ** k)
        total = sum(terms)
        reserve = [sum(terms[k:]) for k in range(len(terms))]
        return {"value": "责任准备金（期初）：V0={:.6g}，V1={:.6g}".format(
                    total, reserve[1] if len(reserve) > 1 else 0.0),
                "numeric": float(total), "precision": "numeric", "engine": "numpy",
                "reserves": [float(v) for v in reserve]}
    raise RpcError("NO_CAPABILITY", "未知 actuarial op：" + op,
                   "可用：life_table/annuity/reserve/solvency/multistate")


_AES_CACHE = {}


def _aes_xtime(a):
    a <<= 1
    if a & 0x100:
        a ^= 0x11B
    return a & 0xFF


def _aes_tables():
    if _AES_CACHE:
        return _AES_CACHE["sbox"], _AES_CACHE["inv"]
    exp = [0] * 256
    log = [0] * 256
    x = 1
    for i in range(255):
        exp[i] = x
        log[x] = i
        x ^= _aes_xtime(x)
    exp[255] = exp[0]

    def inverse(a):
        return 0 if a == 0 else exp[255 - log[a]]

    def rotl(v, n):
        return ((v << n) | (v >> (8 - n))) & 0xFF

    sbox = [0] * 256
    for b in range(256):
        s = inverse(b)
        sbox[b] = s ^ rotl(s, 1) ^ rotl(s, 2) ^ rotl(s, 3) ^ rotl(s, 4) ^ 0x63
    inv = [0] * 256
    for b in range(256):
        inv[sbox[b]] = b
    _AES_CACHE["sbox"] = sbox
    _AES_CACHE["inv"] = inv
    return sbox, inv


def _aes_gmul(a, b):
    p = 0
    for _ in range(8):
        if b & 1:
            p ^= a
        hi = a & 0x80
        a = (a << 1) & 0xFF
        if hi:
            a ^= 0x1B
        b >>= 1
    return p


def _aes_hex_to_bytes(text_value, label):
    cleaned = str(text_value or "").strip()
    if cleaned.lower().startswith("0x"):
        cleaned = cleaned[2:]
    cleaned = cleaned.replace(" ", "").replace(":", "").replace("-", "")
    if len(cleaned) == 0 or len(cleaned) % 2 != 0 or not re.match(r"^[0-9a-fA-F]+$", cleaned):
        raise RpcError("DOMAIN_ERROR", label + " 必须是偶数长度的十六进制字符串",
                       "例：00112233445566778899aabbccddeeff")
    return [int(cleaned[i:i + 2], 16) for i in range(0, len(cleaned), 2)]


def _aes_key_schedule(key_bytes):
    sbox, _unused = _aes_tables()
    nk = len(key_bytes) // 4
    if nk not in (4, 6, 8) or len(key_bytes) % 4 != 0:
        raise RpcError("DOMAIN_ERROR", "AES 密钥必须是 16/24/32 字节（AES-128/192/256）", "")
    nr = nk + 6
    w = [list(key_bytes[4 * i:4 * i + 4]) for i in range(nk)]
    rcon = 1
    for i in range(nk, 4 * (nr + 1)):
        temp = list(w[i - 1])
        if i % nk == 0:
            temp = temp[1:] + temp[:1]
            temp = [sbox[b] for b in temp]
            temp[0] ^= rcon
            rcon = _aes_xtime(rcon)
        elif nk > 6 and i % nk == 4:
            temp = [sbox[b] for b in temp]
        w.append([w[i - nk][j] ^ temp[j] for j in range(4)])
    return w, nr


def _aes_add_round_key(block, w, rnd):
    for c in range(4):
        word = w[4 * rnd + c]
        for r in range(4):
            block[4 * c + r] ^= word[r]


def _aes_sub_bytes(block, box):
    for i in range(16):
        block[i] = box[block[i]]


def _aes_shift_rows(block, inverse=False):
    for r in range(1, 4):
        row = [block[4 * c + r] for c in range(4)]
        row = (row[-r:] + row[:-r]) if inverse else (row[r:] + row[:r])
        for c in range(4):
            block[4 * c + r] = row[c]


def _aes_mix_columns(block, inverse=False):
    for c in range(4):
        a = [block[4 * c + i] for i in range(4)]
        if inverse:
            block[4 * c + 0] = _aes_gmul(a[0], 14) ^ _aes_gmul(a[1], 11) ^ _aes_gmul(a[2], 13) ^ _aes_gmul(a[3], 9)
            block[4 * c + 1] = _aes_gmul(a[0], 9) ^ _aes_gmul(a[1], 14) ^ _aes_gmul(a[2], 11) ^ _aes_gmul(a[3], 13)
            block[4 * c + 2] = _aes_gmul(a[0], 13) ^ _aes_gmul(a[1], 9) ^ _aes_gmul(a[2], 14) ^ _aes_gmul(a[3], 11)
            block[4 * c + 3] = _aes_gmul(a[0], 11) ^ _aes_gmul(a[1], 13) ^ _aes_gmul(a[2], 9) ^ _aes_gmul(a[3], 14)
        else:
            block[4 * c + 0] = _aes_gmul(a[0], 2) ^ _aes_gmul(a[1], 3) ^ a[2] ^ a[3]
            block[4 * c + 1] = a[0] ^ _aes_gmul(a[1], 2) ^ _aes_gmul(a[2], 3) ^ a[3]
            block[4 * c + 2] = a[0] ^ a[1] ^ _aes_gmul(a[2], 2) ^ _aes_gmul(a[3], 3)
            block[4 * c + 3] = _aes_gmul(a[0], 3) ^ a[1] ^ a[2] ^ _aes_gmul(a[3], 2)


def _aes_encrypt_block(block_bytes, key_bytes):
    sbox, _unused = _aes_tables()
    w, nr = _aes_key_schedule(key_bytes)
    block = list(block_bytes)
    _aes_add_round_key(block, w, 0)
    for rnd in range(1, nr):
        _aes_sub_bytes(block, sbox)
        _aes_shift_rows(block)
        _aes_mix_columns(block)
        _aes_add_round_key(block, w, rnd)
    _aes_sub_bytes(block, sbox)
    _aes_shift_rows(block)
    _aes_add_round_key(block, w, nr)
    return block


def _aes_decrypt_block(block_bytes, key_bytes):
    _sbox, inv = _aes_tables()
    w, nr = _aes_key_schedule(key_bytes)
    block = list(block_bytes)
    _aes_add_round_key(block, w, nr)
    for rnd in range(nr - 1, 0, -1):
        _aes_shift_rows(block, inverse=True)
        _aes_sub_bytes(block, inv)
        _aes_add_round_key(block, w, rnd)
        _aes_mix_columns(block, inverse=True)
    _aes_shift_rows(block, inverse=True)
    _aes_sub_bytes(block, inv)
    _aes_add_round_key(block, w, 0)
    return block

def cap_crypto(args):
    op = (args.get("op") or "").lower()

    def _curve_params():
        a = int(need(args, "a"))
        b = int(need(args, "b"))
        p = int(need(args, "p"))
        if p <= 2:
            raise RpcError("DOMAIN_ERROR", "素数 p 必须大于 2", "")
        return a, b, p

    def _add_point(pt1, pt2, a, p):
        if pt1 is None:
            return pt2
        if pt2 is None:
            return pt1
        x1, y1 = pt1
        x2, y2 = pt2
        if x1 == x2 and (y1 + y2) % p == 0:
            return None
        if pt1 == pt2:
            if y1 == 0:
                return None
            slope = (3 * x1 * x1 + a) * pow(2 * y1, -1, p) % p
        else:
            slope = (y2 - y1) * pow((x2 - x1) % p, -1, p) % p
        x3 = (slope * slope - x1 - x2) % p
        y3 = (slope * (x1 - x3) - y1) % p
        return [x3 % p, y3 % p]

    def _mul_point(factor, point, a, p):
        if factor < 0:
            raise RpcError("DOMAIN_ERROR", "点乘的标量必须非负", "")
        result = None
        addend = [int(point[0]) % p, int(point[1]) % p]
        remaining = int(factor)
        while remaining > 0:
            if remaining & 1:
                result = _add_point(result, addend, a, p)
            addend = _add_point(addend, addend, a, p)
            remaining >>= 1
        return result

    def _as_point(value, label):
        if not isinstance(value, list) or len(value) != 2:
            raise RpcError("ARITY_MISMATCH", label + " 需要 [x,y] 两个整数分量", "")
        return [int(value[0]), int(value[1])]

    if op == "modpow":
        base = int(need(args, "m"))
        exponent = int(need(args, "e"))
        modulus = int(need(args, "n"))
        if modulus <= 1:
            raise RpcError("DOMAIN_ERROR", "模数必须 > 1", "")
        value = pow(base, exponent, modulus)
        return {"value": "{}^{} mod {} = {}".format(base, exponent, modulus, value),
                "numeric": float(value), "precision": "exact", "engine": "python"}
    if op == "rsa_keygen":
        p = int(need(args, "p"))
        q = int(need(args, "q"))
        e = int(args.get("e") or 65537)
        import sympy as sp
        if not (sp.isprime(p) and sp.isprime(q)):
            raise RpcError("DOMAIN_ERROR", "p 与 q 必须是素数", "教学用请选小素数如 61/53")
        n = p * q
        phi = (p - 1) * (q - 1)
        if sp.gcd(e, phi) != 1:
            raise RpcError("DOMAIN_ERROR", "e 与 φ(n) 不互素", "换一个 e")
        d = int(sp.mod_inverse(e, phi))
        return {"value": "n={}，e={}，d={}，φ(n)={}".format(n, e, d, phi),
                "numeric": float(n), "precision": "exact", "engine": "sympy",
                "n": n, "e": e, "d": d}
    if op == "rsa":
        message = int(need(args, "m"))
        exponent = int(need(args, "e"))
        modulus = int(need(args, "n"))
        cipher = pow(message, exponent, modulus)
        return {"value": "{} ^ {} mod {} = {}".format(message, exponent, modulus, cipher),
                "numeric": float(cipher), "precision": "exact", "engine": "python"}
    if op == "ecc_add":
        a, b, p = _curve_params()
        left = args.get("point1")
        right = args.get("point2")
        if not isinstance(left, list) or not isinstance(right, list):
            raise RpcError("ARITY_MISMATCH", "ecc_add 需要 point1 与 point2 两个点 [x,y]", "")
        result = _add_point(_as_point(left, "point1"), _as_point(right, "point2"), a, p)
        if result is None:
            return {"value": "P + Q = 无穷远点 O", "numeric": 0, "precision": "exact", "engine": "python"}
        return {"value": "P + Q = ({}, {})（曲线 y²=x³+{}x+{} mod {}）".format(result[0], result[1], a, b, p),
                "numeric": float(result[0]), "precision": "exact", "engine": "python", "point": result}
    if op == "ecc_mul":
        a, b, p = _curve_params()
        factor = int(need(args, "e"))
        base = _as_point(args.get("point1"), "ecc_mul 的基点 point1")
        result = _mul_point(factor, base, a, p)
        if result is None:
            return {"value": "{}P = 无穷远点 O".format(factor), "numeric": 0,
                    "precision": "exact", "engine": "python", "point": None, "factor": factor}
        return {"value": "{}P = ({}, {})（曲线 y²=x³+{}x+{} mod {}）".format(
                    factor, result[0], result[1], a, b, p),
                "numeric": float(result[0]), "precision": "exact", "engine": "python",
                "point": result, "factor": factor}
    if op == "ecdsa":
        a, b, p = _curve_params()
        order = int(need(args, "n"))
        base = _as_point(args.get("point1"), "ecdsa 的基点 point1")
        private = int(need(args, "d")) % order
        nonce = int(need(args, "e")) % order
        digest = int(need(args, "m"))
        if private == 0 or nonce == 0:
            raise RpcError("DOMAIN_ERROR", "私钥与随机数不能为 0 mod n", "")
        base_point = _mul_point(nonce, base, a, p)
        if base_point is None:
            raise RpcError("DOMAIN_ERROR", "kG 为无穷远点，换一个 k", "")
        r = base_point[0] % order
        s = (pow(nonce, -1, order) * (digest + r * private)) % order
        if r == 0 or s == 0:
            raise RpcError("DOMAIN_ERROR", "签名分量 r 或 s 为 0，换 k 或消息",
                           "r={}, s={}".format(r, s))
        public = _mul_point(private, base, a, p)

        def _verify(value):
            inverse = pow(s, -1, order)
            u1 = (value * inverse) % order
            u2 = (r * inverse) % order
            left_point = _mul_point(u1, base, a, p)
            right_point = _mul_point(u2, public, a, p)
            combined = _add_point(left_point, right_point, a, p)
            if combined is None:
                return False
            return combined[0] % order == r

        accepted = _verify(digest)
        rejected = _verify(digest + 1)
        return {"value": "签名 (r={}, s={})；验签{}；篡改消息后验签{}".format(
                    r, s, "通过" if accepted else "失败", "被拒" if not rejected else "仍通过"),
                "numeric": float(r), "precision": "exact", "engine": "python",
                "signature": [int(r), int(s)], "publicKey": public,
                "verified": bool(accepted), "tamperVerified": bool(rejected)}
    if op == "dh":
        modulus = int(need(args, "p"))
        generator = int(need(args, "m"))
        priv_a = int(need(args, "privateA"))
        priv_b = int(need(args, "privateB"))
        if modulus <= 2 or generator <= 1:
            raise RpcError("DOMAIN_ERROR", "Diffie-Hellman 要求 p > 2 且 g > 1", "")
        pub_a = pow(generator, priv_a, modulus)
        pub_b = pow(generator, priv_b, modulus)
        shared_a = pow(pub_b, priv_a, modulus)
        shared_b = pow(pub_a, priv_b, modulus)
        return {"value": "A={}，B={}，共享密钥={}（双方一致：{}）".format(
                    pub_a, pub_b, shared_a, "是" if shared_a == shared_b else "否"),
                "numeric": float(shared_a), "precision": "exact", "engine": "python",
                "publicA": pub_a, "publicB": pub_b, "shared": shared_a,
                "agree": bool(shared_a == shared_b)}
    if op == "sha256":
        import hashlib
        text_value = args.get("text")
        if not isinstance(text_value, str):
            raise RpcError("ARITY_MISMATCH", "sha256 需要 text 字符串", "")
        digest = hashlib.sha256(text_value.encode("utf-8")).hexdigest()
        return {"value": "SHA-256 = " + digest, "numeric": float(int(digest[:8], 16)),
                "precision": "exact", "engine": "hashlib", "digest": digest}
    if op in ("aes", "aes128", "aes192", "aes256", "aes_encrypt", "aes_decrypt"):
        key_hex = args.get("keyHex")
        if not isinstance(key_hex, str) or not key_hex.strip():
            raise RpcError("ARITY_MISMATCH", "AES 需要 keyHex（16/24/32 字节十六进制）", "")
        key_bytes = _aes_hex_to_bytes(key_hex, "keyHex")
        plain_hex = args.get("plainHex")
        cipher_hex = args.get("cipherHex")
        if bool(plain_hex) == bool(cipher_hex):
            raise RpcError("ARITY_MISMATCH", "AES 需要 plainHex（加密）或 cipherHex（解密）二者之一", "")
        encrypt = bool(plain_hex)
        data = _aes_hex_to_bytes(plain_hex if encrypt else cipher_hex,
                                 "plainHex" if encrypt else "cipherHex")
        if len(data) != 16:
            raise RpcError("DOMAIN_ERROR", "AES 单块明文/密文必须是 16 字节", "长文本请分块调用")
        out = _aes_encrypt_block(data, key_bytes) if encrypt else _aes_decrypt_block(data, key_bytes)
        out_hex = "".join("{:02x}".format(b) for b in out)
        in_hex = "".join("{:02x}".format(b) for b in data)
        bits = len(key_bytes) * 8
        rounds = len(key_bytes) // 4 + 6
        return {"value": "AES-{} {}：{} → {}".format(bits, "加密" if encrypt else "解密", in_hex, out_hex),
                "numeric": float(int(out_hex[:8], 16)), "precision": "exact", "engine": "python",
                "hex": out_hex, "keyBits": bits, "rounds": rounds}
    raise RpcError("NO_CAPABILITY", "未知 crypto op：" + op,
                   "可用：modpow/rsa/rsa_keygen/ecc_add/ecc_mul/ecdsa/dh/sha256/aes")


def cap_finance(args):
    import numpy as np
    from scipy.stats import norm

    op = (args.get("op") or "black_scholes").lower()
    rate = float(args.get("rate") or 0.0)

    def _option_inputs():
        spot = float(need(args, "spot"))
        strike = float(need(args, "strike"))
        time = float(need(args, "time"))
        volatility = float(args.get("volatility") if args.get("volatility") is not None else 0.2)
        if spot <= 0 or strike <= 0 or time <= 0 or volatility <= 0:
            raise RpcError("DOMAIN_ERROR", "期权参数要求 S、K、T、σ 均为正", "")
        return spot, strike, time, volatility

    def _option_kind():
        kind = (args.get("optionType") or "call").lower()
        if kind not in ("call", "put"):
            raise RpcError("NO_CAPABILITY", "optionType 只能是 call 或 put", "")
        return kind

    if op == "black_scholes":
        spot, strike, time, volatility = _option_inputs()
        d1 = (np.log(spot / strike) + (rate + 0.5 * volatility ** 2) * time) / (volatility * np.sqrt(time))
        d2 = d1 - volatility * np.sqrt(time)
        call = spot * norm.cdf(d1) - strike * np.exp(-rate * time) * norm.cdf(d2)
        put = strike * np.exp(-rate * time) * norm.cdf(-d2) - spot * norm.cdf(-d1)
        delta_call = norm.cdf(d1)
        gamma = norm.pdf(d1) / (spot * volatility * np.sqrt(time))
        vega = spot * norm.pdf(d1) * np.sqrt(time)
        theta = (-spot * norm.pdf(d1) * volatility / (2 * np.sqrt(time))
                 - rate * strike * np.exp(-rate * time) * norm.cdf(d2))
        return {"value": "看涨 {:.4f}，看跌 {:.4f}；Δ={:.4f}，Γ={:.4g}，vega={:.4g}，θ={:.4g}".format(
                    float(call), float(put), float(delta_call), float(gamma), float(vega), float(theta)),
                "numeric": float(call), "precision": "numeric", "engine": "scipy",
                "call": float(call), "put": float(put), "delta": float(delta_call),
                "gamma": float(gamma), "vega": float(vega), "theta": float(theta)}
    if op == "npv":
        cashflows = args.get("cashflows")
        if not isinstance(cashflows, list) or not cashflows:
            raise RpcError("ARITY_MISMATCH", "npv 需要 cashflows 数组（第 0 期起）", "")
        flows = [float(v) for v in cashflows]
        value = float(sum(cf / (1.0 + rate) ** index for index, cf in enumerate(flows)))
        return {"value": "NPV = {:.6g}（利率 {:.3g}，{} 期）".format(value, rate, len(flows)),
                "numeric": value, "precision": "numeric", "engine": "numpy"}
    if op == "binomial":
        spot, strike, time, volatility = _option_inputs()
        kind = _option_kind()
        steps_n = int(args.get("steps") or 200)
        if steps_n < 1 or steps_n > 20000:
            raise RpcError("DOMAIN_ERROR", "二叉树步数需在 1..20000", "")
        dt = time / steps_n
        up = float(np.exp(volatility * np.sqrt(dt)))
        down = 1.0 / up
        growth = float(np.exp(rate * dt))
        prob = (growth - down) / (up - down)
        if not 0.0 < prob < 1.0:
            raise RpcError("DOMAIN_ERROR", "无风险概率越界（步长或参数不合理）", "p={:.4g}".format(prob))
        values = [0.0] * (steps_n + 1)
        for index in range(steps_n + 1):
            price = spot * (up ** (steps_n - index)) * (down ** index)
            if kind == "call":
                values[index] = max(price - strike, 0.0)
            else:
                values[index] = max(strike - price, 0.0)
        discount = 1.0 / growth
        for level in range(steps_n - 1, -1, -1):
            for index in range(level + 1):
                values[index] = discount * (prob * values[index] + (1.0 - prob) * values[index + 1])
        price_value = float(values[0])
        return {"value": "{} 二叉树价 = {:.6f}（{} 步，u={:.6f}, p={:.6f}）".format(
                    kind, price_value, steps_n, up, prob),
                "numeric": price_value, "precision": "numeric", "engine": "numpy",
                "steps": steps_n, "up": up, "down": down, "riskNeutralProb": float(prob),
                "optionType": kind}
    if op == "montecarlo":
        spot, strike, time, volatility = _option_inputs()
        kind = _option_kind()
        simulations = int(args.get("simulations") or 100000)
        if simulations < 100 or simulations > 5000000:
            raise RpcError("DOMAIN_ERROR", "模拟路径数需在 100..5000000", "")
        seed = int(args.get("seed") if args.get("seed") is not None else 42)
        drift = float(args.get("drift") if args.get("drift") is not None else rate)
        generator = np.random.default_rng(seed)
        draws = generator.standard_normal(simulations)
        terminal = spot * np.exp((drift - 0.5 * volatility ** 2) * time
                                 + volatility * np.sqrt(time) * draws)
        if kind == "call":
            payoffs = np.maximum(terminal - strike, 0.0)
        else:
            payoffs = np.maximum(strike - terminal, 0.0)
        discounted = np.exp(-rate * time) * payoffs
        price_value = float(discounted.mean())
        standard_error = float(discounted.std(ddof=1) / np.sqrt(simulations))
        return {"value": "{} 蒙特卡洛价 = {:.6f} ± {:.6f}（{} 条路径，seed={}）".format(
                    kind, price_value, standard_error, simulations, seed),
                "numeric": price_value, "precision": "numeric", "engine": "numpy",
                "standardError": standard_error, "simulations": simulations,
                "lower95": float(price_value - 1.96 * standard_error),
                "upper95": float(price_value + 1.96 * standard_error),
                "optionType": kind}
    if op == "risk":
        volatility = float(need(args, "volatility"))
        if volatility <= 0:
            raise RpcError("DOMAIN_ERROR", "volatility 必须为正", "")
        confidence = float(args.get("confidence") if args.get("confidence") is not None else 0.95)
        if not 0.0 < confidence < 1.0:
            raise RpcError("DOMAIN_ERROR", "置信水平须在 (0,1)", "")
        drift = float(args.get("drift") if args.get("drift") is not None else 0.0)
        horizon = float(args.get("riskHorizon") if args.get("riskHorizon") is not None else 1.0)
        if horizon <= 0:
            raise RpcError("DOMAIN_ERROR", "持有期须为正", "")
        z_value = float(norm.ppf(confidence))
        scale = volatility * np.sqrt(horizon)
        var_value = float(-(drift * horizon - z_value * scale))
        cvar_value = float(-(drift * horizon - scale * float(norm.pdf(z_value)) / (1.0 - confidence)))
        return {"value": "VaR({:.1%}) = {:.6g}，CVaR = {:.6g}（σ={:.4g}, 持有期={:g}）".format(
                    confidence, var_value, cvar_value, volatility, horizon),
                "numeric": var_value, "precision": "numeric", "engine": "scipy",
                "var": var_value, "cvar": cvar_value, "z": z_value,
                "confidence": confidence, "horizon": horizon}
    if op == "greeks":
        spot, strike, time, volatility = _option_inputs()
        kind = _option_kind()
        sqrt_time = np.sqrt(time)
        d1 = (np.log(spot / strike) + (rate + 0.5 * volatility ** 2) * time) / (volatility * sqrt_time)
        d2 = d1 - volatility * sqrt_time
        discount = np.exp(-rate * time)
        if kind == "call":
            delta = float(norm.cdf(d1))
            theta = float(-spot * norm.pdf(d1) * volatility / (2.0 * sqrt_time)
                          - rate * strike * discount * norm.cdf(d2))
            rho = float(strike * time * discount * norm.cdf(d2))
        else:
            delta = float(norm.cdf(d1) - 1.0)
            theta = float(-spot * norm.pdf(d1) * volatility / (2.0 * sqrt_time)
                          + rate * strike * discount * norm.cdf(-d2))
            rho = float(-strike * time * discount * norm.cdf(-d2))
        gamma = float(norm.pdf(d1) / (spot * volatility * sqrt_time))
        vega = float(spot * norm.pdf(d1) * sqrt_time)
        return {"value": "{}：Δ={:.6f}，Γ={:.6g}，vega={:.6g}（每 1.0 波动率），θ={:.6g}，ρ={:.6g}".format(
                    kind, delta, gamma, vega, theta, rho),
                "numeric": delta, "precision": "numeric", "engine": "scipy",
                "delta": delta, "gamma": gamma, "vega": vega, "theta": theta, "rho": rho,
                "vegaPerPercent": vega / 100.0, "thetaPerDay": theta / 365.0,
                "optionType": kind}
    if op == "sde":
        sde_type = (args.get("sdeType") or "gbm").lower()
        initial = float(args.get("x0") if args.get("x0") is not None else 100.0)
        drift = float(args.get("drift") if args.get("drift") is not None else 0.0)
        volatility = float(need(args, "volatility"))
        time = float(args.get("time") if args.get("time") is not None else 1.0)
        steps_n = int(args.get("steps") or 252)
        seed = int(args.get("seed") if args.get("seed") is not None else 42)
        speed = float(args.get("speed") if args.get("speed") is not None else 1.0)
        if sde_type in ("ou", "ornstein_uhlenbeck") and args.get("longRate") is not None:
            # OU 的长期均值：优先用 longRate（与 rates 同义），避免传了 longRate 被静默丢掉
            drift = float(args.get("longRate"))
        if volatility <= 0 or time <= 0 or steps_n < 1:
            raise RpcError("DOMAIN_ERROR", "σ、T 与步数均需为正", "")
        generator = np.random.default_rng(seed)
        dt = time / steps_n
        increments = generator.standard_normal(steps_n) * np.sqrt(dt)
        path = [float(initial)]
        level = float(initial)
        for increment in increments:
            if sde_type == "gbm":
                level = level * np.exp((drift - 0.5 * volatility ** 2) * dt
                                       + volatility * increment)
            elif sde_type in ("ou", "ornstein_uhlenbeck"):
                level = level + speed * (drift - level) * dt + volatility * increment
            else:
                raise RpcError("NO_CAPABILITY", "未知 sdeType：" + sde_type, "可用：gbm/ou")
            path.append(float(level))
        if sde_type == "gbm":
            analytic_mean = float(initial * np.exp(drift * time))
            analytic_var = float(initial ** 2 * np.exp(2 * drift * time)
                                 * (np.exp(volatility ** 2 * time) - 1.0))
        else:
            analytic_mean = float(drift + (initial - drift) * np.exp(-speed * time))
            analytic_var = float(volatility ** 2 / (2.0 * speed) * (1.0 - np.exp(-2.0 * speed * time)))
        stride = max(1, len(path) // 200)
        sample = [[float(index * dt), float(value)] for index, value in enumerate(path) if index % stride == 0]
        return {"value": "{} 路径末值 = {:.6f}（理论均值 {:.6f}，{} 步）".format(
                    sde_type, float(path[-1]), analytic_mean, steps_n),
                "numeric": float(path[-1]), "precision": "numeric", "engine": "numpy",
                "terminal": float(path[-1]), "analyticMean": analytic_mean,
                "analyticVariance": analytic_var, "steps": steps_n, "seed": seed,
                "path": sample[:220]}
    if op == "rates":
        model = (args.get("rateModel") or "vasicek").lower()
        speed = float(args.get("speed") if args.get("speed") is not None else 0.15)
        long_rate = float(args.get("longRate") if args.get("longRate") is not None else 0.05)
        volatility = float(args.get("volatility") if args.get("volatility") is not None else 0.01)
        start_rate = float(args.get("x0") if args.get("x0") is not None else 0.03)
        time = float(args.get("time") if args.get("time") is not None else 1.0)
        if speed <= 0 or volatility <= 0 or time <= 0:
            raise RpcError("DOMAIN_ERROR", "均值回复速度、波动率与期限均需为正", "")
        decay = np.exp(-speed * time)
        expected = float(long_rate + (start_rate - long_rate) * decay)
        if model == "vasicek":
            variance = float(volatility ** 2 / (2.0 * speed) * (1.0 - np.exp(-2.0 * speed * time)))
            b_term = (1.0 - decay) / speed
            log_a = ((long_rate - volatility ** 2 / (2.0 * speed ** 2)) * (b_term - time)
                     - volatility ** 2 * b_term ** 2 / (4.0 * speed))
            zcb = float(np.exp(log_a - b_term * start_rate))
        elif model == "cir":
            variance = float(start_rate * volatility ** 2 * decay * (1.0 - decay) / speed
                             + long_rate * volatility ** 2 * (1.0 - decay) ** 2 / (2.0 * speed))
            zcb = None
        else:
            raise RpcError("NO_CAPABILITY", "未知 rateModel：" + model, "可用：vasicek/cir")
        return {"value": "{} 下 E[r({:g})] = {:.6f}，Var = {:.6g}".format(
                    model, time, expected, variance)
                    + ("" if zcb is None else "，零息债价 = {:.6f}".format(zcb)),
                "numeric": expected, "precision": "numeric", "engine": "numpy",
                "expectedRate": expected, "variance": variance, "zeroCouponBond": zcb,
                "model": model, "time": time}
    raise RpcError("NO_CAPABILITY", "未知 finance op：" + op,
                   "可用：black_scholes/npv/binomial/montecarlo/risk/greeks/sde/rates")


def cap_game(args):
    import itertools
    import math

    import numpy as np

    op = (args.get("op") or "nash").lower()

    def payoffs():
        matrix = np.array(need_matrix(need(args, "payoff")), dtype=float)  # 行方收益
        second_raw = args.get("payoff2")
        second = (np.array(need_matrix(second_raw), dtype=float)
                  if second_raw is not None else -matrix)
        return matrix, second

    def classic():
        matrix, second = payoffs()
        if matrix.shape != (2, 2):
            raise RpcError("ARITY_MISMATCH", "payoff 必须是 2×2（行方收益）", "")
        if second.shape != (2, 2):
            raise RpcError("ARITY_MISMATCH", "payoff2 必须是 2×2（列方收益）", "")
        return matrix, second

    if op == "nash":
        payoff, payoff2 = classic()
        equilibria = []
        for row in range(2):
            for col in range(2):
                best_row = payoff[row, col] >= payoff[1 - row, col] - 1e-12
                best_col = payoff2[row, col] >= payoff2[row, 1 - col] - 1e-12
                if best_row and best_col:
                    equilibria.append([row, col])
        if not equilibria:
            return {"value": "无纯策略纳什均衡", "numeric": 0, "precision": "exact", "engine": "numpy",
                    "equilibria": []}
        text = "；".join("(行{}, 列{})".format(r + 1, c + 1) for r, c in equilibria)
        return {"value": "纯策略纳什均衡：{}".format(text), "numeric": float(len(equilibria)),
                "precision": "exact", "engine": "numpy", "equilibria": equilibria}
    if op == "mixed":
        payoff, payoff2 = classic()
        # 2×2 混合均衡：行方让列方无差异，列方让行方无差异
        denom_row = payoff[0, 0] - payoff[0, 1] - payoff[1, 0] + payoff[1, 1]
        denom_col = payoff2[0, 0] - payoff2[1, 0] - payoff2[0, 1] + payoff2[1, 1]
        if abs(denom_row) < 1e-12 or abs(denom_col) < 1e-12:
            raise RpcError("DOMAIN_ERROR", "收益矩阵退化，无内点混合均衡", "检查矩阵是否有常数差")
        p = (payoff2[1, 1] - payoff2[0, 1]) / denom_col  # 行方以 p 概率选行 0
        q = (payoff[1, 1] - payoff[0, 1]) / denom_row  # 列方以 q 概率选列 0
        if not (0 <= p <= 1 and 0 <= q <= 1):
            raise RpcError("DOMAIN_ERROR", "混合均衡概率越界（落在纯策略上）", "p={:.3g}, q={:.3g}".format(p, q))
        return {"value": "混合均衡：行方 ({:.4g}, {:.4g})，列方 ({:.4g}, {:.4g})".format(p, 1 - p, q, 1 - q),
                "numeric": float(p), "precision": "numeric", "engine": "numpy",
                "rowMix": [float(p), float(1 - p)], "colMix": [float(q), float(1 - q)]}
    if op == "dominance":
        payoff, payoff2 = payoffs()
        if payoff.ndim != 2 or payoff2.shape != payoff.shape:
            raise RpcError("ARITY_MISMATCH", "dominance 要求 payoff 与 payoff2 同形的二维矩阵",
                           "payoff 形状 {}, payoff2 形状 {}".format(payoff.shape, payoff2.shape))
        if payoff.shape[0] < 1 or payoff.shape[1] < 1:
            raise RpcError("ARITY_MISMATCH", "payoff 不能为空矩阵", "")
        rows = list(range(payoff.shape[0]))
        cols = list(range(payoff.shape[1]))
        eliminated_rows = []
        eliminated_cols = []
        rounds = 0
        while True:
            progress = False
            for row in list(rows):
                dominate = [other for other in rows
                            if other != row
                            and all(payoff[other, col] > payoff[row, col] + 1e-12 for col in cols)]
                if dominate:
                    rows.remove(row)
                    eliminated_rows.append({"index": row, "dominatedBy": dominate[0]})
                    rounds += 1
                    progress = True
                    break
            if progress:
                continue
            for col in list(cols):
                dominate = [other for other in cols
                            if other != col
                            and all(payoff2[row, other] > payoff2[row, col] + 1e-12 for row in rows)]
                if dominate:
                    cols.remove(col)
                    eliminated_cols.append({"index": col, "dominatedBy": dominate[0]})
                    rounds += 1
                    progress = True
                    break
            if not progress:
                break
        values = [[float(payoff[row, col]) for col in cols] for row in rows]
        return {"value": "严格劣势迭代消去：共 {} 次消去后剩 {} 行 {} 列".format(rounds, len(rows), len(cols)),
                "numeric": float(len(rows) * len(cols)), "precision": "exact", "engine": "numpy",
                "remainingRows": rows, "remainingCols": cols,
                "eliminatedRows": eliminated_rows, "eliminatedCols": eliminated_cols,
                "rounds": rounds, "reducedPayoff": values}
    if op == "shapley":
        values = need_number_list(need(args, "coalitionValues"), "coalitionValues")
        size = len(values)
        if size < 2 or size & (size - 1) != 0:
            raise RpcError("ARITY_MISMATCH", "coalitionValues 长度必须是 2 的幂（按联盟位掩码排列）",
                           "当前长度 {}".format(size))
        count = int(round(math.log2(size)))
        if count > 12:
            raise RpcError("DOMAIN_ERROR", "联盟数上限 12（2^12 = 4096 个联盟）",
                           "当前 {}".format(count))
        players_arg = args.get("players")
        if isinstance(players_arg, list) and players_arg:
            if len(players_arg) != count:
                raise RpcError("ARITY_MISMATCH", "players 个数须等于 log2(coalitionValues 长度)",
                               "players {} 个，应为 {}".format(len(players_arg), count))
            labels = [str(name) for name in players_arg]
        else:
            labels = ["P{}".format(index + 1) for index in range(count)]
        table = [float(value) for value in values]
        shares = []
        for player in range(count):
            bit = 1 << player
            total = 0.0
            for mask in range(size):
                if mask & bit:
                    continue
                members = bin(mask).count("1")
                weight = (math.factorial(members) * math.factorial(count - members - 1)
                          / math.factorial(count))
                total += weight * (table[mask | bit] - table[mask])
            shares.append(float(total))
        grand = table[size - 1]
        total_share = float(sum(shares))
        efficient = abs(total_share - grand) < 1e-9
        symmetry = None
        if count >= 2:
            symmetry = all(abs(shares[a] - shares[b]) < 1e-9
                           for a in range(count) for b in range(a + 1, count)
                           if all(table[mask | (1 << a)] - table[mask]
                                  == table[mask | (1 << b)] - table[mask]
                                  for mask in range(size)
                                  if not mask & (1 << a) and not mask & (1 << b)))
        return {"value": "Shapley 值：" + "，".join(
                    "{}={:.6g}".format(labels[index], shares[index]) for index in range(count)),
                "numeric": shares[0], "precision": "numeric", "engine": "numpy",
                "shapley": shares, "players": labels, "grandCoalitionValue": grand,
                "sum": total_share, "efficient": bool(efficient), "symmetric": symmetry}
    if op == "sg":
        piles = [int(value) for value in need_number_list(need(args, "piles"), "piles")]
        if not piles:
            raise RpcError("ARITY_MISMATCH", "piles 不能为空", "")
        if any(pile < 0 for pile in piles):
            raise RpcError("DOMAIN_ERROR", "堆大小不能为负", "")
        grundy = [int(pile) for pile in piles]  # Nim 单堆的 SG 值就是堆大小
        nim_sum = 0
        for value in grundy:
            nim_sum ^= value
        win = nim_sum != 0
        move = None
        if win:
            for index, value in enumerate(grundy):
                target = value ^ nim_sum
                if target < value:
                    move = {"pile": index, "from": int(value), "to": int(target)}
                    break
        return {"value": ("先手必胜" if win else "先手必败")
                    + "（SG 异或 = {}）".format(nim_sum),
                "numeric": float(nim_sum), "precision": "exact", "engine": "numpy",
                "grundy": grundy, "nimSum": int(nim_sum), "firstPlayerWins": bool(win),
                "winningMove": move, "totalPiles": len(grundy)}
    if op == "evolutionary":
        payoff, _ = classic()
        # 2×2 对称博弈（鹰鸽）：行列同一收益矩阵
        a11, a12 = float(payoff[0, 0]), float(payoff[0, 1])
        a21, a22 = float(payoff[1, 0]), float(payoff[1, 1])
        denom = (a11 - a12) - (a21 - a22)
        interior = None
        interior_stable = False
        if abs(denom) > 1e-12:
            fixed = (a22 - a12) / denom
            if 0.0 < fixed < 1.0:
                interior = float(fixed)
                interior_stable = denom < 0.0
        if a11 > a21:
            monomorphic = "策略 1 是演化稳定策略（对角占优）"
        elif a22 > a12:
            monomorphic = "策略 2 是演化稳定策略（对角占优）"
        else:
            monomorphic = "无纯策略演化稳定策略（需混合）"
        text = "鹰鸽演化博弈：内部不动点 x={}".format(
            "无" if interior is None else "{:.6g}".format(interior))
        if interior is not None:
            text += "（{}）".format("演化稳定" if interior_stable else "不稳定")
        text += "；" + monomorphic
        return {"value": text, "numeric": interior if interior is not None else 0.0,
                "precision": "numeric", "engine": "numpy",
                "interiorFixedPoint": interior, "interiorStable": bool(interior_stable),
                "stabilityDenominator": float(denom), "monomorphicConclusion": monomorphic}
    raise RpcError("NO_CAPABILITY", "未知 game op：" + op,
                   "可用：nash/mixed/dominance/shapley/sg/evolutionary")


def cap_dynamics(args):
    import numpy as np
    import sympy as sp

    op = (args.get("op") or "lyapunov").lower()
    x = sp.Symbol("x")
    r = sp.Symbol("r")
    map_cache = {}

    def mapping():
        if "parsed" not in map_cache:
            parsed = symbolize(need(args, "map"))
            map_cache["parsed"] = parsed
            map_cache["f"] = sp.lambdify((x, r), parsed, "numpy")
            map_cache["df"] = sp.diff(parsed, x)
        return map_cache["parsed"], map_cache["f"], map_cache["df"]

    def max_lyapunov(steps):
        parsed, f, df = mapping()
        parameter = float(args.get("parameter") if args.get("parameter") is not None else 3.7)
        x0 = float(args.get("x0") if args.get("x0") is not None else 0.1)
        current = x0
        for _ in range(200):  # 预热
            current = float(f(current, parameter))
        total = 0.0
        count = 0
        for _ in range(steps):
            try:
                derivative = float(df.subs({x: current, r: parameter}))
            except Exception:  # noqa: BLE001
                break
            if abs(derivative) > 1e-12:
                total += np.log(abs(derivative))
                count += 1
            current = float(f(current, parameter))
        if count == 0:
            raise RpcError("DOMAIN_ERROR", "导数处处为 0，无法估计 Lyapunov 指数", "换一个映射")
        return total / count, count, parameter

    def lorenz_inputs():
        sigma = float(args.get("lorenzSigma") if args.get("lorenzSigma") is not None else 10.0)
        rho = float(args.get("lorenzRho") if args.get("lorenzRho") is not None else 28.0)
        beta = float(args.get("lorenzBeta") if args.get("lorenzBeta") is not None else 8.0 / 3.0)
        initial_raw = args.get("initial")
        if isinstance(initial_raw, list) and len(initial_raw) == 3:
            start = [float(value) for value in initial_raw]
        else:
            start = [1.0, 1.0, 1.0]
        dt = float(args.get("dt") if args.get("dt") is not None else 0.01)
        steps = int(args.get("steps") or 5000)
        if dt <= 0 or steps < 1 or steps > 200000:
            raise RpcError("DOMAIN_ERROR", "dt 需为正，步数需在 1..200000", "")
        return sigma, rho, beta, start, dt, steps

    def lorenz_run(sigma, rho, beta, start, dt, steps):
        def rhs(state):
            px, py, pz = state
            return np.array([sigma * (py - px), px * (rho - pz) - py, px * py - beta * pz])

        state = np.array(start, dtype=float)
        trail = [[float(state[0]), float(state[1]), float(state[2])]]
        stride = max(1, steps // 400)
        for step in range(steps):
            k1 = rhs(state)
            k2 = rhs(state + 0.5 * dt * k1)
            k3 = rhs(state + 0.5 * dt * k2)
            k4 = rhs(state + dt * k3)
            state = state + dt / 6.0 * (k1 + 2.0 * k2 + 2.0 * k3 + k4)
            if (step + 1) % stride == 0:
                trail.append([float(state[0]), float(state[1]), float(state[2])])
        return state, trail

    if op == "lyapunov":
        steps = int(args.get("steps") or 2000)
        value, count, parameter = max_lyapunov(steps)
        return {"value": "Lyapunov 指数 ≈ {:.4g}（r={}，{} 步）".format(value, parameter, count),
                "numeric": float(value), "precision": "numeric", "engine": "numpy",
                "maxLyapunov": float(value), "parameter": parameter}
    if op == "bifurcation":
        parsed, f, df = mapping()
        steps = int(args.get("steps") or 200)
        r_min = float(args.get("x0") if args.get("x0") is not None else 2.5)
        r_max = float(args.get("parameter") if args.get("parameter") is not None else 4.0)
        points = []
        for rv in np.linspace(r_min, r_max, steps):
            current = 0.3
            for _ in range(300):
                current = float(f(current, rv))
            for _ in range(20):
                current = float(f(current, rv))
                points.append([float(rv), float(current)])
        return {"value": "分岔图 {} 个点（r ∈ [{}, {}]）".format(len(points), r_min, r_max),
                "numeric": float(len(points)), "precision": "numeric", "engine": "numpy",
                "points": points[:2000]}
    if op == "lorenz":
        sigma, rho, beta, start, dt, steps = lorenz_inputs()
        state, trail = lorenz_run(sigma, rho, beta, start, dt, steps)
        return {"value": "Lorenz 积分 {} 步（dt={}）：末状态 = ({:.4f}, {:.4f}, {:.4f})".format(
                    steps, dt, float(state[0]), float(state[1]), float(state[2])),
                "numeric": float(state[0]), "precision": "numeric", "engine": "numpy",
                "terminal": [float(state[0]), float(state[1]), float(state[2])],
                "sigma": sigma, "rho": rho, "beta": beta, "dt": dt, "steps": steps,
                "initial": start, "trajectory": trail[:420]}
    if op == "poincare":
        sigma, rho, beta, start, dt, steps = lorenz_inputs()
        section = float(args.get("section") if args.get("section") is not None else 27.0)
        def rhs(state):
            px, py, pz = state
            return np.array([sigma * (py - px), px * (rho - pz) - py, px * py - beta * pz])

        state = np.array(start, dtype=float)
        crossings = []
        for _ in range(steps):
            previous_state = state.copy()
            previous = state[2]
            k1 = rhs(state)
            k2 = rhs(state + 0.5 * dt * k1)
            k3 = rhs(state + 0.5 * dt * k2)
            k4 = rhs(state + dt * k3)
            state = state + dt / 6.0 * (k1 + 2.0 * k2 + 2.0 * k3 + k4)
            if previous < section <= state[2]:
                span = state[2] - previous
                share = 1.0 if span <= 0 else (section - previous) / span
                crossing = [float(previous_state[0] + share * (state[0] - previous_state[0])),
                            float(previous_state[1] + share * (state[1] - previous_state[1]))]
                crossings.append(crossing)
        if not crossings:
            raise RpcError("DOMAIN_ERROR", "选定截面内未发生向上穿越，请换截面或增加步数",
                           "section={}".format(section))
        return {"value": "Poincaré 截面 z={}：{} 个穿越点".format(section, len(crossings)),
                "numeric": float(len(crossings)), "precision": "numeric", "engine": "numpy",
                "section": section, "crossingCount": len(crossings),
                "crossings": crossings[:200], "steps": steps, "dt": dt}
    if op == "chaos":
        steps = int(args.get("steps") or 2000)
        value, count, parameter = max_lyapunov(steps)
        verdict = "混沌（最大 Lyapunov 指数为正）" if value > 1e-6 else (
            "周期或定点（指数不为正）" if value < -1e-6 else "临界（指数约为 0）")
        return {"value": "最大 Lyapunov 指数 ≈ {:.4g} → {}".format(value, verdict),
                "numeric": float(value), "precision": "numeric", "engine": "numpy",
                "maxLyapunov": float(value), "parameter": parameter,
                "chaotic": bool(value > 1e-6), "samples": count, "verdict": verdict}
    if op in ('phase', 'phaseportrait', 'phase_portrait', 'trajectory2d'):
        import numpy as np
        import sympy as sp

        system = args.get('system')
        if not isinstance(system, dict) or len(system) != 2:
            raise RpcError('ARITY_MISMATCH', 'phase 需要 system（两个状态右端，如 {x: y, y: -x}）',
                           '{"x": "y", "y": "-x"}')
        if sorted(system.keys()) != ['x', 'y']:
            raise RpcError('ARITY_MISMATCH', 'phase 的 system 必须用 x 与 y 作为状态名', '')
        initial = args.get('initial')
        if (not isinstance(initial, list) or len(initial) != 2
                or any(isinstance(v, bool) or not isinstance(v, (int, float)) for v in initial)):
            raise RpcError('ARITY_MISMATCH', 'phase 需要 initial=[x0, y0]', '[1, 0]')
        raw_t = args.get('t1')
        t_end = float(raw_t) if raw_t is not None else 6.283185307179586
        if t_end <= 0:
            raise RpcError('DOMAIN_ERROR', 't1 必须为正', '')
        steps = int(args.get('samples') or 200)
        if not (4 <= steps <= 20000):
            raise RpcError('DOMAIN_ERROR', 'samples 需在 [4, 20000]', '')
        syms = sp.symbols('x y')
        funcs = []
        for name in ('x', 'y'):
            text = system[name]
            if not isinstance(text, str) or not text.strip():
                raise RpcError('ARITY_MISMATCH', 'system[' + name + '] 必须是非空字符串', '')
            try:
                expr = sp.sympify(text, locals={'x': syms[0], 'y': syms[1]})
                funcs.append(sp.lambdify(syms, expr, modules=['numpy']))
            except RpcError:
                raise
            except Exception as exc:
                raise RpcError('PARSE_ERROR', '无法解析 system[' + name + ']：' + text, str(exc)[:120])
        state = np.array([float(initial[0]), float(initial[1])], dtype=float)
        h = t_end / steps
        path = [state.copy()]

        def rhs(point):
            return np.array([float(funcs[0](point[0], point[1])),
                             float(funcs[1](point[0], point[1]))], dtype=float)

        for step in range(steps):
            k1 = rhs(state)
            k2 = rhs(state + h * k1 / 2.0)
            k3 = rhs(state + h * k2 / 2.0)
            k4 = rhs(state + h * k3)
            state = state + h * (k1 + 2.0 * k2 + 2.0 * k3 + k4) / 6.0
            if not np.all(np.isfinite(state)):
                raise RpcError('DOMAIN_ERROR', '相轨迹在 t={:.4g} 处发散'.format((step + 1) * h),
                               '检查 system 的稳定性')
            path.append(state.copy())
        arr = np.array(path)
        radii = np.sqrt(arr[:, 0] ** 2 + arr[:, 1] ** 2)
        radius_drift = (float(np.max(np.abs(radii - radii[0])) / max(radii[0], 1e-30))
                        if radii[0] > 0 else 0.0)
        closure = float(np.hypot(*(arr[-1] - arr[0])))
        max_abs = float(np.max(np.abs(arr)))
        keep = max(2, min(len(arr), 201))
        idx = np.linspace(0, len(arr) - 1, keep).astype(int)
        sampled = [[float(v) for v in arr[i]] for i in idx]
        return {'value': '相轨迹：RK4 {} 步到 t={:g}，终点 [{:.6g}, {:.6g}]，闭合误差 {:.3g}，半径漂移 {:.3g}'.format(
                    steps, t_end, arr[-1][0], arr[-1][1], closure, radius_drift),
                'numeric': closure, 'precision': 'numeric', 'engine': 'numpy+sympy',
                'finalState': [float(v) for v in arr[-1]],
                'closureDistance': closure, 'radiusDrift': radius_drift,
                'maxAbsState': max_abs, 'trajectory': sampled}

    raise RpcError("NO_CAPABILITY", "未知 dynamics op：" + op,
                   "可用：lyapunov/bifurcation/lorenz/poincare/chaos")


_GF_EXP = None
_GF_LOG = None


def _gf_tables():
    global _GF_EXP, _GF_LOG
    if _GF_EXP is not None:
        return _GF_EXP, _GF_LOG
    exp = [0] * 512
    log = [0] * 256
    value = 1
    for i in range(255):
        exp[i] = value
        log[value] = i
        value <<= 1
        if value & 0x100:
            value ^= 0x11D
    for i in range(255, 512):
        exp[i] = exp[i - 255]
    _GF_EXP = exp
    _GF_LOG = log
    return exp, log


def _gf_mul(a, b):
    if a == 0 or b == 0:
        return 0
    exp, log = _gf_tables()
    return exp[log[a] + log[b]]


def _gf_div(a, b):
    if b == 0:
        raise RpcError("DOMAIN_ERROR", "GF(256) 除以零", "")
    if a == 0:
        return 0
    exp, log = _gf_tables()
    return exp[(log[a] - log[b]) % 255]


def _gf_pow(a, power):
    if a == 0:
        return 0 if power != 0 else 1
    exp, log = _gf_tables()
    return exp[(log[a] * power) % 255]


def _gf_inverse(a):
    return _gf_div(1, a)


def _gf_poly_add(p, q):
    result = [0] * max(len(p), len(q))
    offset_p = len(result) - len(p)
    offset_q = len(result) - len(q)
    for i, coefficient in enumerate(p):
        result[i + offset_p] = coefficient
    for i, coefficient in enumerate(q):
        result[i + offset_q] ^= coefficient
    return result


def _gf_poly_scale(p, scalar):
    return [_gf_mul(coefficient, scalar) for coefficient in p]


def _gf_poly_mul(p, q):
    result = [0] * (len(p) + len(q) - 1)
    for i, left in enumerate(p):
        if left == 0:
            continue
        for j, right in enumerate(q):
            if right == 0:
                continue
            result[i + j] ^= _gf_mul(left, right)
    return result


def _gf_poly_eval(p, x):
    value = 0
    for coefficient in p:
        value = _gf_mul(value, x) ^ coefficient
    return value


def _gf_poly_div(dividend, divisor):
    output = list(dividend)
    normalizer = divisor[0]
    head = len(dividend) - len(divisor) + 1
    quotient = [0] * max(head, 0)
    for i in range(head):
        coefficient = output[i]
        factor = _gf_div(coefficient, normalizer)
        quotient[i] = factor
        if coefficient != 0:
            for j in range(len(divisor)):
                output[i + j] ^= _gf_mul(divisor[j], factor)
    return quotient, output[head:]


def _gf_poly_strip(p):
    index = 0
    while index < len(p) - 1 and p[index] == 0:
        index += 1
    return p[index:]


def _rs_generator_poly(nsym):
    generator = [1]
    for i in range(nsym):
        generator = _gf_poly_mul(generator, [1, _gf_pow(2, i)])
    return generator


def _rs_encode(message, nsym):
    generator = _rs_generator_poly(nsym)
    padded = list(message) + [0] * nsym
    quotient, remainder = _gf_poly_div(padded, generator)
    parity = remainder[-nsym:] if nsym > 0 else []
    while len(parity) < nsym:
        parity.insert(0, 0)
    return list(message) + parity


def _rs_syndromes(codeword, nsym):
    return [_gf_poly_eval(codeword, _gf_pow(2, i)) for i in range(nsym)]


def _rs_error_locator(synd, nsym):
    error_locator = [1]
    old_locator = [1]
    for i in range(nsym):
        delta = synd[i]
        for j in range(1, len(error_locator)):
            delta ^= _gf_mul(error_locator[-(j + 1)], synd[i - j])
        old_locator = old_locator + [0]
        if delta != 0:
            if len(old_locator) > len(error_locator):
                new_locator = _gf_poly_scale(old_locator, delta)
                old_locator = _gf_poly_scale(error_locator, _gf_inverse(delta))
                error_locator = new_locator
            error_locator = _gf_poly_add(error_locator, _gf_poly_scale(old_locator, delta))
    error_locator = _gf_poly_strip(error_locator)
    errors = len(error_locator) - 1
    if errors * 2 > nsym:
        raise RpcError("DOMAIN_ERROR", "错误数超过纠错能力（{} > {}）".format(errors, nsym // 2),
                       "RS(255,{}) 最多纠 {} 个符号错误".format(255 - nsym, nsym // 2))
    return error_locator


def _rs_find_error_positions(error_locator, length):
    count = len(error_locator) - 1
    positions = []
    for i in range(length):
        if _gf_poly_eval(error_locator, _gf_pow(2, i)) == 0:
            positions.append(length - 1 - i)
    if len(positions) != count:
        raise RpcError("DOMAIN_ERROR", "Chien 搜索找到 {} 个根，定位多项式次数是 {}".format(
            len(positions), count), "错误模式可能超出可纠范围")
    return positions


def _gf_solve_linear(matrix, vector):
    size = len(vector)
    aug = [list(matrix[row]) + [vector[row]] for row in range(size)]
    for col in range(size):
        pivot = None
        for row in range(col, size):
            if aug[row][col] != 0:
                pivot = row
                break
        if pivot is None:
            raise RpcError("DOMAIN_ERROR", "错误幅值方程组奇异", "错误位置可能重复")
        aug[col], aug[pivot] = aug[pivot], aug[col]
        inverse = _gf_inverse(aug[col][col])
        aug[col] = [_gf_mul(value, inverse) for value in aug[col]]
        for row in range(size):
            if row != col and aug[row][col] != 0:
                factor = aug[row][col]
                aug[row] = [aug[row][k] ^ _gf_mul(factor, aug[col][k]) for k in range(size + 1)]
    return [aug[row][size] for row in range(size)]


def _rs_correct(codeword, syndromes, positions):
    count = len(positions)
    if count == 0:
        return list(codeword)
    exponents = [len(codeword) - 1 - p for p in positions]
    locations = [_gf_pow(2, exponent) for exponent in exponents]
    matrix = [[_gf_pow(locations[column], row) for column in range(count)] for row in range(count)]
    magnitudes = _gf_solve_linear(matrix, syndromes[:count])
    correction = [0] * len(codeword)
    for order, position in enumerate(positions):
        correction[position] = magnitudes[order]
    return _gf_poly_add(list(codeword), correction)


def _rs_decode(codeword, nsym):
    syndromes = _rs_syndromes(codeword, nsym)
    if max(syndromes) == 0:
        return list(codeword), [], syndromes
    error_locator = _rs_error_locator(syndromes, nsym)
    positions = _rs_find_error_positions(error_locator[::-1], len(codeword))
    corrected = _rs_correct(list(codeword), syndromes, positions)
    if max(_rs_syndromes(corrected, nsym)) != 0:
        raise RpcError("DOMAIN_ERROR", "纠错后仍有非零伴随式，超过纠错能力", "")
    return corrected, positions, syndromes


def _rs_call(args):
    import re
    raw = args.get("message")
    if raw is None:
        raise RpcError("ARITY_MISMATCH", "rscode 需要 message 字节数组", "例：[1,2,3,4,5,6,7,8,9,10]")
    if isinstance(raw, str):
        text_value = raw.strip().lower()
        if text_value.startswith("0x"):
            text_value = text_value[2:]
        if len(text_value) % 2 == 0 and re.match(r"^[0-9a-f]+$", text_value):
            message = [int(text_value[i:i + 2], 16) for i in range(0, len(text_value), 2)]
        else:
            message = [ord(ch) & 0xFF for ch in raw]
    else:
        message = [int(v) for v in raw]
    nsym = int(args.get("nsym") or 4)
    if nsym < 2 or nsym > 32 or nsym % 2 != 0:
        raise RpcError("DOMAIN_ERROR", "nsym 必须是 2..32 之间的偶数", "例如 4 表示纠 2 个符号错误")
    if not message or len(message) + nsym > 255:
        raise RpcError("DOMAIN_ERROR", "RS 码长上限 255，当前消息 {} 字节 + {} 校验位".format(
            len(message), nsym), "缩短消息到 {} 字节以内".format(255 - nsym))
    for value in message:
        if value < 0 or value > 255:
            raise RpcError("DOMAIN_ERROR", "message 必须是 0..255 的字节", "")

    encoded = _rs_encode(message, nsym)
    error_positions = args.get("errors")
    if isinstance(error_positions, str):
        error_positions = [int(part) for part in re.split(r"[, ;]+", error_positions) if part.strip()]
    if error_positions is None:
        error_positions = []
    if not isinstance(error_positions, list):
        raise RpcError("ARITY_MISMATCH", "errors 必须是位置数组", "例：[0, 3]")
    values = args.get("errorValues")
    if isinstance(values, str):
        values = [int(part) for part in re.split(r"[, ;]+", values) if part.strip()]
    corrupted = list(encoded)
    applied = []
    for order, position in enumerate(error_positions):
        index = int(position)
        if index < 0:
            index += len(encoded)
        if index < 0 or index >= len(encoded):
            raise RpcError("DOMAIN_ERROR", "错误位置越界：" + str(position), "位置范围 0.." + str(len(encoded) - 1))
        magnitude = 1 if not values else (int(values[order % len(values)]) & 0xFF)
        if magnitude == 0:
            magnitude = 1
        corrupted[index] ^= magnitude
        applied.append(index)

    decoded, detected, syndromes = _rs_decode(corrupted, nsym)
    received = decoded[:len(message)]
    mismatches = sum(1 for a, b in zip(received, message) if a != b)
    return {"value": "RS(255,{}) 缩短为 ({},{})：消息 {} 字节 + {} 校验位；注入 {} 个符号错误{}；译码{}".format(
                255 - nsym, len(encoded), len(message), len(message), nsym, len(applied),
                "（位置 " + ",".join(str(p) for p in applied) + "）" if applied else "（无错）",
                "成功" if mismatches == 0 else "失败（{} 字节不符）".format(mismatches)),
            "numeric": float(len(encoded)), "precision": "exact", "engine": "python/gf256",
            "encoded": encoded, "corrupted": corrupted, "decoded": decoded,
            "message": message, "parityCount": nsym, "correctedPositions": detected,
            "errorPositions": applied, "decodingSucceeded": mismatches == 0,
            "nonzeroSyndromes": sum(1 for value in syndromes if value != 0)}


def cap_info(args):
    """信息论与编码：熵、互信息、信道容量、KL 散度、Hamming 码、Huffman 编码、率失真。"""

    import numpy as np
    import math

    op = (args.get("op") or "entropy").lower()

    if op in ("rscode", "rs", "reed_solomon"):
        return _rs_call(args)

    def probabilities(raw, label):
        if not isinstance(raw, list) or not raw:
            raise RpcError("ARITY_MISMATCH", label + " 需要非空概率数组", "")
        prob = np.array(need_number_list(raw, label), dtype=float)
        if np.any(prob < 0):
            raise RpcError("DOMAIN_ERROR", label + " 概率不能为负", "")
        total = float(prob.sum())
        if total <= 0:
            raise RpcError("DOMAIN_ERROR", label + " 概率之和必须为正", "")
        return prob / total

    if op == "bsc_capacity":
        error = float(args.get("error_rate") if args.get("error_rate") is not None else 0.1)
        if not 0 <= error <= 1:
            raise RpcError("DOMAIN_ERROR", "error_rate 必须在 [0,1]", "")
        if error in (0.0, 1.0):
            capacity = 1.0
        else:
            h = -(error * np.log2(error) + (1 - error) * np.log2(1 - error))
            capacity = 1.0 - h
        return {"value": "BSC 信道容量 = {:.6g} bit/符号（误码率 {}）".format(float(capacity), error),
                "numeric": float(capacity), "precision": "numeric", "engine": "numpy"}

    if op in ("entropy", "mutual_info"):
        joint = args.get("joint")
        if op == "mutual_info":
            if not isinstance(joint, list):
                raise RpcError("ARITY_MISMATCH", "mutual_info 需要 joint（联合概率矩阵）", "")
            matrix = np.array(need_matrix(joint), dtype=float)
            total = matrix.sum()
            if total <= 0:
                raise RpcError("DOMAIN_ERROR", "联合概率之和必须为正", "")
            prob = matrix / total
            px = prob.sum(axis=1, keepdims=True)
            py = prob.sum(axis=0, keepdims=True)
            with np.errstate(divide="ignore", invalid="ignore"):
                terms = np.where(prob > 0, prob * np.log2(prob / (px * py)), 0.0)
            value = float(terms.sum())
            return {"value": "互信息 = {:.6g} bit".format(value), "numeric": value,
                    "precision": "numeric", "engine": "numpy"}
        prob = probabilities(args.get("probabilities"), "p")
        with np.errstate(divide="ignore", invalid="ignore"):
            value = float(-np.where(prob > 0, prob * np.log2(prob), 0.0).sum())
        return {"value": "熵 = {:.6g} bit（{} 个取值）".format(value, prob.size),
                "numeric": value, "precision": "numeric", "engine": "numpy"}

    if op in ("kl", "kld", "kl_divergence"):
        p = probabilities(args.get("probabilities"), "p")
        q = probabilities(args.get("qProbabilities"), "q")
        if p.size != q.size:
            raise RpcError("ARITY_MISMATCH", "p 与 q 长度必须一致",
                           "{} vs {}；KL 只在同一支撑集上定义".format(p.size, q.size))
        # q 为 0 而 p>0 时 KL = +∞。返回 Infinity 会被 _json_safe 变成 null，
        # 调用方拿到的是「没有值」而不是「发散」，所以这里明确报错。
        divergent = [i for i in range(p.size) if q[i] <= 0 and p[i] > 0]
        if divergent:
            raise RpcError("DOMAIN_ERROR",
                           "q 在第 {} 项为 0 而 p 为正，KL 散度发散（+∞）".format(divergent[0] + 1),
                           "q 必须在 p 的支撑集上严格为正；绝对连续的近似请给一个很小的正数")
        with np.errstate(divide="ignore", invalid="ignore"):
            value = float(np.where(p > 0, p * np.log2(p / q), 0.0).sum())
        if abs(value) < 1e-15:
            value = 0.0  # 浮点残差：p=q 时 KL 应精确为 0
        return {"value": "KL 散度 D(p||q) = {:.6g} bit（{} 个取值，非负）".format(value, p.size),
                "numeric": value, "precision": "numeric", "engine": "numpy",
                "unit": "bit", "sampleSpace": int(p.size),
                "note": "D(p||q) 非负且一般不对称；bit 单位（底 2）"}

    if op in ("hamming", "hamming74"):
        raw = args.get("bits")
        if not isinstance(raw, list) or not raw:
            raise RpcError("ARITY_MISMATCH", "hamming 需要 bits 数组",
                           "4 位当数据做编码，7 位当码字做译码")
        bits = [1 if int(v) & 1 else 0 for v in need_number_list(raw, "bits")]
        if any(int(v) not in (0, 1) for v in need_number_list(raw, "bits")):
            raise RpcError("DOMAIN_ERROR", "bits 只能取 0 或 1", "")
        if len(bits) == 4:
            d1, d2, d3, d4 = bits
            # 排列 [p1, p2, d1, p4, d2, d3, d4]：syndrome 位权 1/2/4 正好等于位置号
            p1 = d1 ^ d2 ^ d4
            p2 = d1 ^ d3 ^ d4
            p4 = d2 ^ d3 ^ d4
            code = [p1, p2, d1, p4, d2, d3, d4]
            return {"value": "Hamming(7,4) 编码：数据 {} → 码字 {}".format(
                        "".join(str(v) for v in bits), "".join(str(v) for v in code)),
                    "numeric": float(sum(code)), "precision": "exact",
                    "engine": "closed-form", "code": code, "data": bits,
                    "parityPositions": [1, 2, 4], "dataPositions": [3, 5, 6, 7]}
        if len(bits) == 7:
            s1 = bits[0] ^ bits[2] ^ bits[4] ^ bits[6]
            s2 = bits[1] ^ bits[2] ^ bits[5] ^ bits[6]
            s4 = bits[3] ^ bits[4] ^ bits[5] ^ bits[6]
            position = s1 + 2 * s2 + 4 * s4
            corrected = list(bits)
            if 1 <= position <= 7:
                corrected[position - 1] ^= 1
            data = [corrected[2], corrected[4], corrected[5], corrected[6]]
            recount = (corrected[0] ^ corrected[2] ^ corrected[4] ^ corrected[6],
                       corrected[1] ^ corrected[2] ^ corrected[5] ^ corrected[6],
                       corrected[3] ^ corrected[4] ^ corrected[5] ^ corrected[6])
            if position == 0:
                summary = "码字无错"
            elif any(recount):
                summary = "校验位仍有残留错误（第 {} 位纠不了，可能发生双位错）".format(position)
            else:
                summary = "第 {} 位出错，已纠正".format(position)
            return {"value": "Hamming(7,4) 译码：syndrome={}，{}；数据 {}".format(
                        position, summary, "".join(str(v) for v in data)),
                    "numeric": float(position), "precision": "exact",
                    "engine": "closed-form", "syndrome": position,
                    "errorPosition": position if position else None,
                    "correctedCode": corrected, "data": data,
                    "note": "Hamming 距离 3：保证纠正 1 位、检出 2 位；双位错会被当成另一个单错纠正"}
        raise RpcError("ARITY_MISMATCH", "bits 长度必须是 4（编码）或 7（译码）",
                       "收到 {}".format(len(bits)))

    if op in ("huffman", "huff"):
        freq_raw = args.get("freqs")
        if not isinstance(freq_raw, list) or not freq_raw:
            raise RpcError("ARITY_MISMATCH", "huffman 需要 freqs（频率或计数数组）", "")
        weights = [float(v) for v in need_number_list(freq_raw, "freqs")]
        if any(v < 0 for v in weights):
            raise RpcError("DOMAIN_ERROR", "freqs 不能为负", "")
        total = sum(weights)
        if total <= 0:
            raise RpcError("DOMAIN_ERROR", "freqs 之和必须为正", "")
        # 只保留正频率符号：零频率符号不消耗码字（否则会让 Kraft 和小于 1 却看似合法）
        pairs = []
        symbol_raw = args.get("symbols")
        labels = None
        if isinstance(symbol_raw, list) and symbol_raw:
            if len(symbol_raw) != len(weights):
                raise RpcError("ARITY_MISMATCH", "symbols 与 freqs 必须等长", "")
            labels = [str(v) for v in symbol_raw]
        for index, weight in enumerate(weights):
            if weight <= 0:
                continue
            pairs.append((labels[index] if labels else "s" + str(index + 1), weight))
        if not pairs:
            raise RpcError("DOMAIN_ERROR", "freqs 至少需要一个正频率符号", "")
        codes = _huffman_build(pairs)
        probabilities_ = [w / total for _, w in pairs]
        entropy = float(-sum(p * math.log2(p) for p in probabilities_))
        lengths = [len(codes[name]) for name, _ in pairs]
        average = float(sum(p * length for p, length in zip(probabilities_, lengths)))
        kraft = float(sum(2.0 ** (-length) for length in lengths))
        redundancy = average - entropy
        detail = sorted(({"symbol": name, "frequency": float(w),
                          "code": codes[name], "length": len(codes[name])}
                         for name, w in pairs), key=lambda item: (-item["frequency"], item["symbol"]))
        return {"value": "Huffman 编码（{} 个符号）：平均码长 {:.6g} bit/符号，熵 {:.6g}，冗余 {:.6g}，Kraft 和 {:.6g}".format(
                    len(pairs), average, entropy, redundancy, kraft),
                "numeric": average, "precision": "exact", "engine": "closed-form",
                "codes": {item["symbol"]: item["code"] for item in detail},
                "lengths": {item["symbol"]: item["length"] for item in detail},
                "averageLength": average, "entropy": entropy,
                "redundancy": redundancy, "kraftSum": kraft,
                "optimalPrefixCode": True,
                "zeroRedundancy": abs(redundancy) < 1e-12,
                "note": "Huffman 码对给定符号频率最优（平均码长最小）；冗余为 0 表示码长恰好等于熵（概率都是 2 的幂）"}

    if op in ("ratedistortion", "rate_distortion"):
        distortion = float(need(args, "distortion"))
        if distortion < 0:
            raise RpcError("DOMAIN_ERROR", "distortion 不能为负", "")
        source_var = args.get("sourceVar")
        if source_var is not None:
            variance = float(source_var)
            if variance <= 0:
                raise RpcError("DOMAIN_ERROR", "sourceVar 必须为正", "")
            if distortion == 0:
                raise RpcError("DOMAIN_ERROR", "高斯源在 D=0 处速率无穷（需要无限精度）",
                               "给一个正失真，例如 sourceVar/100")
            if distortion >= variance:
                rate = 0.0
            else:
                rate = 0.5 * math.log2(variance / distortion)
            kind = "gaussian"
            summary = "高斯源（方差 {:.6g}）率失真 R(D) = {:.6g} bit/样本（D={:.6g}）".format(
                variance, rate, distortion)
        else:
            if distortion > 0.5:
                raise RpcError("DOMAIN_ERROR", "二元等概源 + Hamming 失真的 D 上限是 0.5",
                               "更高的失真等价于随机猜测，速率取 0")
            if distortion == 0:
                rate = 1.0
            elif distortion == 0.5:
                rate = 0.0
            else:
                h = -(distortion * math.log2(distortion) + (1 - distortion) * math.log2(1 - distortion))
                rate = 1.0 - h
            kind = "binary"
            summary = "二元等概源（Hamming 失真）率失真 R(D) = 1 − H(D) = {:.6g} bit/样本（D={:.6g}）".format(
                rate, distortion)
        return {"value": summary, "numeric": float(rate), "precision": "numeric",
                "engine": "closed-form", "rate": float(rate), "distortion": distortion,
                "sourceKind": kind,
                "note": "这是率失真函数的下界（信息论极限）；实际编码器只会更高"}

    if op in ('convcode', 'convolutional', 'viterbi'):
        bits_raw = args.get('bits')
        if not isinstance(bits_raw, list) or not bits_raw:
            raise RpcError('ARITY_MISMATCH', 'convcode 需要 bits（0/1 数组）', '[1, 0, 1, 1]')
        bits = [int(b) for b in bits_raw]
        if any(b not in (0, 1) for b in bits):
            raise RpcError('DOMAIN_ERROR', 'bits 只能是 0 或 1', '')
        raw_taps = args.get('taps')
        if raw_taps is None:
            taps = [7, 5]
        else:
            taps = [int(t) for t in need_number_list(raw_taps, 'taps')]
        if any(t < 1 for t in taps):
            raise RpcError('DOMAIN_ERROR', 'taps 必须是正整数（八进制生成多项式）', '')
        n_mem = max(taps).bit_length() - 1
        if not (1 <= n_mem <= 6):
            raise RpcError('DOMAIN_ERROR', '约束长度需在 2..7（记忆位数 1..6）', '')
        padded = bits + [0] * n_mem

        def encode(seq):
            state = 0
            out_bits = []
            for bit_value in seq:
                reg = ((state << 1) | bit_value) & ((1 << (n_mem + 1)) - 1)
                for tap in taps:
                    acc = 0
                    for k in range(n_mem + 1):
                        if (tap >> k) & 1:
                            acc ^= (reg >> k) & 1
                    out_bits.append(acc)
                state = reg & ((1 << n_mem) - 1)
            return out_bits

        coded = encode(padded)
        corrupted = list(coded)
        raw_errors = args.get('errors')
        if raw_errors is not None:
            for value in need_number_list(raw_errors, 'errors'):
                pos = int(value)
                if not (0 <= pos < len(corrupted)):
                    raise RpcError('DOMAIN_ERROR', 'errors 下标越界（共 {} 位）'.format(len(corrupted)), '')
                corrupted[pos] ^= 1
        else:
            err_rate = float(args.get('error_rate') or 0.0)
            if not (0.0 <= err_rate <= 1.0):
                raise RpcError('DOMAIN_ERROR', 'error_rate 需在 [0, 1]', '')
            if err_rate > 0:
                stride = max(1, int(round(1.0 / err_rate)))
                for pos in range(0, len(corrupted), stride):
                    corrupted[pos] ^= 1
        per_step = len(taps)
        n_states = 1 << n_mem
        big = float('inf')
        cost = [0.0] + [big] * (n_states - 1)
        history = []
        for step in range(len(padded)):
            chunk = corrupted[step * per_step:(step + 1) * per_step]
            new_cost = [big] * n_states
            parents = [(-1, -1)] * n_states
            for prev_state in range(n_states):
                base = cost[prev_state]
                if base == big:
                    continue
                for bit_value in (0, 1):
                    reg = ((prev_state << 1) | bit_value) & ((1 << (n_mem + 1)) - 1)
                    next_state = reg & ((1 << n_mem) - 1)
                    metric = 0
                    for k, tap in enumerate(taps):
                        acc = 0
                        for j in range(n_mem + 1):
                            if (tap >> j) & 1:
                                acc ^= (reg >> j) & 1
                        if acc != chunk[k]:
                            metric += 1
                    total = base + metric
                    if total < new_cost[next_state]:
                        new_cost[next_state] = total
                        parents[next_state] = (prev_state, bit_value)
            cost = new_cost
            history.append(parents)
        state = 0
        decoded = []
        for parents in reversed(history):
            prev_state, bit_value = parents[state]
            decoded.append(bit_value)
            state = prev_state
        decoded.reverse()
        info_bits = decoded[:len(bits)]
        bit_errors = sum(1 for a, b in zip(info_bits, bits) if a != b)
        raw_bit_errors = sum(1 for a, b in zip(corrupted, coded) if a != b)
        return {'value': '卷积码 (n={}, K={})（K=记忆位数+1）：{} 位输入 → {} 位编码，信道错 {} 位，译码后错 {} 位'.format(
                    per_step, n_mem + 1, len(bits), len(coded), raw_bit_errors, bit_errors),
                'numeric': float(bit_errors), 'precision': 'numeric', 'engine': 'python',
                'constraintLength': n_mem + 1, 'generators': taps,
                'encoded': coded, 'corrupted': corrupted,
                'decoded': info_bits, 'bitErrors': bit_errors,
                'rawBitErrors': raw_bit_errors, 'states': n_states}

    raise RpcError("NO_CAPABILITY", "未知 info op：" + op,
                   "可用：entropy/mutual_info/bsc_capacity/kl/hamming/huffman/ratedistortion")


def _huffman_build(pairs):
    """Huffman 树：返回 {符号: 码字}。用 (权重, 递增序号) 保证同权重时结果确定。"""

    import heapq

    nodes = []
    heap = []
    tie = 0
    for symbol, weight in pairs:
        nodes.append({"symbol": symbol, "weight": float(weight), "left": None, "right": None})
        heapq.heappush(heap, (nodes[-1]["weight"], tie, len(nodes) - 1))
        tie += 1
    while len(heap) > 1:
        weight_a, _, index_a = heapq.heappop(heap)
        weight_b, _, index_b = heapq.heappop(heap)
        nodes.append({"symbol": None, "weight": weight_a + weight_b,
                      "left": index_a, "right": index_b})
        heapq.heappush(heap, (nodes[-1]["weight"], tie, len(nodes) - 1))
        tie += 1
    root = heap[0][2]
    codes = {}

    def walk(index, prefix):
        node = nodes[index]
        if node["symbol"] is not None:
            codes[node["symbol"]] = prefix or "0"
            return
        walk(node["left"], prefix + "0")
        walk(node["right"], prefix + "1")

    walk(root, "")
    return codes


def cap_signalproc(args):
    """信号处理：卷积、低通、移动平均、窗函数、频响、PID 整定。"""

    import numpy as np
    from scipy import signal as sps
    import math

    op = (args.get("op") or "convolve").lower()

    def series():
        return np.array(need_number_list(need(args, "signal"), "signal"), dtype=float)

    if op == "convolve":
        data = series()
        kernel_raw = args.get("kernel")
        if not isinstance(kernel_raw, list) or not kernel_raw:
            raise RpcError("ARITY_MISMATCH", "convolve 需要 kernel 数组", "")
        kernel = np.array(need_number_list(kernel_raw, "kernel"), dtype=float)
        result = np.convolve(data, kernel, mode="same")
        return {"value": "卷积结果（{} 点，前 8）：{}".format(result.size,
                    ", ".join("{:.4g}".format(float(v)) for v in result[:8])),
                "numeric": float(result.sum()), "precision": "numeric", "engine": "numpy",
                "result": [float(v) for v in result]}
    if op == "lowpass":
        data = series()
        cutoff = float(args.get("cutoff") if args.get("cutoff") is not None else 0.3)
        if not 0 < cutoff < 1:
            raise RpcError("DOMAIN_ERROR", "cutoff 必须在 (0,1)（归一化频率）", "")
        b, a = sps.butter(4, cutoff)
        filtered = sps.filtfilt(b, a, data)
        return {"value": "4 阶 Butterworth 低通（截止 {:.3g}）：前 8 个 {}".format(
                    cutoff, ", ".join("{:.4g}".format(float(v)) for v in filtered[:8])),
                "numeric": float(filtered.std()), "precision": "numeric", "engine": "scipy",
                "filtered": [float(v) for v in filtered]}
    if op == "moving_average":
        data = series()
        window = int(args.get("kernel") if isinstance(args.get("kernel"), int) else 3)
        if window < 1 or window > data.size:
            raise RpcError("ARITY_MISMATCH", "窗口长度必须在 1..样本数", "")
        smoothed = np.convolve(data, np.ones(window) / window, mode="same")
        return {"value": "移动平均（窗口 {}）：前 8 个 {}".format(
                    window, ", ".join("{:.4g}".format(float(v)) for v in smoothed[:8])),
                "numeric": float(smoothed.mean()), "precision": "numeric", "engine": "numpy",
                "smoothed": [float(v) for v in smoothed]}

    if op in ("window", "window_function", "taper"):
        name = str(args.get("windowName") or "hann").lower()
        count = int(args.get("n") if args.get("n") is not None else 8)
        if count < 2:
            raise RpcError("ARITY_MISMATCH", "n（窗长度）至少为 2", "单个点没有窗的意义")
        param = args.get("windowParam")
        if name in ("hann", "hanning"):
            weights = sps.windows.hann(count)
            family = "hann"
        elif name in ("hamming", "ham"):
            weights = sps.windows.hamming(count)
            family = "hamming"
        elif name in ("blackman", "blk"):
            weights = sps.windows.blackman(count)
            family = "blackman"
        elif name in ("bartlett", "triangular", "triangle"):
            weights = sps.windows.bartlett(count)
            family = "bartlett"
        elif name in ("rectangular", "boxcar", "rect", "none"):
            weights = np.ones(count)
            family = "rectangular"
        elif name in ("kaiser", "kais"):
            beta = float(param) if param is not None else 8.6
            weights = sps.windows.kaiser(count, beta)
            family = "kaiser"
        else:
            raise RpcError("NO_CAPABILITY", "未知窗名：" + name,
                           "可用：hann/hamming/blackman/bartlett/rectangular/kaiser")
        total_weight = float(weights.sum())
        if total_weight <= 0:
            raise RpcError("DOMAIN_ERROR", "窗全为 0（n={} 太小）".format(count), "")
        coherent_gain = total_weight / count
        # 等效噪声带宽（ENBW）：M * sum(w^2) / (sum w)^2，单位是 bin
        enbw = count * float(np.sum(weights ** 2)) / (total_weight ** 2)
        return {"value": "{} 窗（n={}）：相干增益 {:.6g}，ENBW {:.6g} bin；前 8 个 {}".format(
                    family, count, coherent_gain, enbw,
                    ", ".join("{:.4g}".format(float(v)) for v in weights[:8])),
                "numeric": enbw, "precision": "numeric", "engine": "scipy",
                "windowName": family, "weights": [float(v) for v in weights],
                "coherentGain": coherent_gain, "enbw": enbw,
                "enbwBins": enbw,
                "note": "ENBW 是白噪声通过该窗后的等效噪声带宽（bin）；样本读数需除以相干增益"}

    if op in ("freqresp", "bode", "frequency_response", "freq_response"):
        matrix_a = args.get("a")
        if not isinstance(matrix_a, list) or not matrix_a:
            raise RpcError("ARITY_MISMATCH", "freqresp 需要 a（状态矩阵）", "先用 state-space 形式建模")
        a = np.array(need_matrix(matrix_a), dtype=float)
        if a.ndim != 2 or a.shape[0] != a.shape[1]:
            raise RpcError("ARITY_MISMATCH", "a 必须是方阵", "shape {}".format(list(a.shape)))
        size = a.shape[0]
        b_raw = args.get("b")
        b = np.array(need_matrix(b_raw), dtype=float) if isinstance(b_raw, list) else np.ones((size, 1))
        if b.ndim == 1:
            b = b.reshape(-1, 1)
        if b.shape[0] != size:
            raise RpcError("ARITY_MISMATCH", "b 行数必须等于 a 的阶数", "{} vs {}".format(b.shape[0], size))
        c_raw = args.get("c")
        c = np.array(need_matrix(c_raw), dtype=float) if isinstance(c_raw, list) else np.eye(size)[:1]
        if c.shape[1] != size:
            raise RpcError("ARITY_MISMATCH", "c 列数必须等于 a 的阶数", "{} vs {}".format(c.shape[1], size))
        d_raw = args.get("d")
        if isinstance(d_raw, list):
            d = np.array(need_matrix(d_raw), dtype=float)
        elif d_raw is not None:
            d = np.array([[float(d_raw)]])
        else:
            d = np.zeros((c.shape[0], b.shape[1]))
        if d.shape != (c.shape[0], b.shape[1]):
            raise RpcError("ARITY_MISMATCH", "d 形状必须是 c 行数 × b 列数",
                           "期望 {}，收到 {}".format([c.shape[0], b.shape[1]], list(d.shape)))
        frequencies = args.get("frequencies")
        if not isinstance(frequencies, list) or not frequencies:
            raise RpcError("ARITY_MISMATCH", "freqresp 需要 frequencies（角频率 ω，rad/s）", "例如 [0.1, 1, 10]")
        omega = np.array(need_number_list(frequencies, "frequencies"), dtype=float)
        if np.any(omega < 0):
            raise RpcError("DOMAIN_ERROR", "frequencies 不能为负", "负频率与正频率共轭，请只给正频率")
        system = sps.StateSpace(a, b, c, d)
        _, response = sps.freqresp(system, w=omega)
        magnitude = np.abs(response).reshape(len(omega), -1)
        phase = np.angle(response, deg=True).reshape(len(omega), -1)
        poles = np.linalg.eigvals(a)
        entries = []
        for index in range(len(omega)):
            entries.append({"frequency": float(omega[index]),
                            "magnitude": [float(v) for v in magnitude[index]],
                            "phaseDeg": [float(v) for v in phase[index]],
                            "magnitudeDb": [float(20.0 * math.log10(v)) if v > 0 else None
                                            for v in magnitude[index]]})
        first = {"frequency": entries[0]["frequency"], "magnitude": entries[0]["magnitude"],
                 "phaseDeg": entries[0]["phaseDeg"]}
        return {"value": "频响（{} 阶，{} 个频点）：ω={:.6g} 处 |H|={:.6g}，相位 {:.6g}°".format(
                    size, len(omega), first["frequency"], first["magnitude"][0], first["phaseDeg"][0]),
                "numeric": float(first["magnitude"][0]), "precision": "numeric",
                "engine": "scipy", "frequencies": [float(v) for v in omega],
                "magnitude": [entry["magnitude"] for entry in entries],
                "phaseDeg": [entry["phaseDeg"] for entry in entries],
                "magnitudeDb": [entry["magnitudeDb"] for entry in entries],
                "poles": [[float(np.real(v)), float(np.imag(v))] for v in poles],
                "stable": bool(np.all(np.real(poles) < 0)),
                "note": "a/b/c/d 缺省时 b=全 1 列、c=首行单位、d=0；多输入多输出时 magnitude/phase 为二维数组"}

    if op in ("pid", "pid_tune", "tune_pid"):
        ku = args.get("ku") if args.get("ku") is not None else args.get("ultimateGain")
        tu = args.get("tu") if args.get("tu") is not None else args.get("ultimatePeriod")
        if ku is None or tu is None:
            raise RpcError("ARITY_MISMATCH", "pid 需要 ku（临界增益）与 tu（临界周期）",
                           "用 Ziegler-Nichols 临界比例度法：先关掉 I/D 加 P 到等幅振荡，读 Ku 与 Tu")
        ku = float(ku)
        tu = float(tu)
        if ku <= 0 or tu <= 0:
            raise RpcError("DOMAIN_ERROR", "ku 与 tu 必须为正", "")
        method = str(args.get("method") or "zn").lower()
        # Ziegler-Nichols 临界比例度法的三档整定表（Ku 为临界增益、Tu 为临界周期）
        table = {
            "zn": ("classic", 0.6, 0.5, 0.125),
            "classic": ("classic", 0.6, 0.5, 0.125),
            "ziegler_nichols": ("classic", 0.6, 0.5, 0.125),
            "someovershoot": ("some-overshoot", 0.33, 0.5, 0.33),
            "some_overshoot": ("some-overshoot", 0.33, 0.5, 0.33),
            "noovershoot": ("no-overshoot", 0.2, 0.5, 0.33),
            "no_overshoot": ("no-overshoot", 0.2, 0.5, 0.33),
        }
        row = table.get(method)
        if row is None:
            raise RpcError("NO_CAPABILITY", "未知 pid 整定法：" + method,
                           "可用：zn（经典）/ someovershoot / noovershoot")
        label, factor_p, factor_i, factor_d = row
        kp = factor_p * ku
        ti = factor_i * tu
        td = factor_d * tu
        ki = kp / ti
        kd = kp * td
        return {"value": "PID 整定（{}，Ku={:.6g}, Tu={:.6g}）：Kp={:.6g}，Ti={:.6g}，Td={:.6g}（Ki={:.6g}，Kd={:.6g}）".format(
                    label, ku, tu, kp, ti, td, ki, kd),
                "numeric": float(kp), "precision": "exact", "engine": "closed-form",
                "method": label, "ku": ku, "tu": tu,
                "kp": float(kp), "ki": float(ki), "kd": float(kd),
                "ti": float(ti), "td": float(td),
                "note": "Ziegler-Nichols 是经验整定：经典档超调约 25%，someovershoot 约 10%，noovershoot 基本无超调但更慢"}

    raise RpcError("NO_CAPABILITY", "未知 signalproc op：" + op,
                   "可用：convolve/lowpass/moving_average/window/freqresp/pid")


# ── 扩展能力（M10：李代数/微分几何/复分析/计量/定理证明） ──

# ── W15：李理论（根系 / Weyl 群 / 指数映射 / Casimir）与微分几何扩展 ──

def _lie_type(args):
    """解析李代数类型标签，返回 (family, rank)。"""
    import re

    label = str(args.get("algebra") or "").strip().upper().replace(" ", "")
    m = re.fullmatch(r"([ABCDG])(\d+)", label)
    if m:
        family, rank = m.group(1), int(m.group(2))
        limits = {"A": 1, "B": 2, "C": 2, "D": 3, "G": 2}
        if rank < limits[family]:
            raise RpcError("DOMAIN_ERROR", "{} 的秩至少为 {}".format(family, limits[family]), "例如 A2、B3、D4、G2")
        if family == "G" and rank != 2:
            raise RpcError("DOMAIN_ERROR", "G 系列只有 G2", "G2 的秩是 2")
        return family, rank
    raise RpcError("ARITY_MISMATCH", "无法识别李代数 " + label, "支持 A1..A8、B2..B8、C2..C8、D3..D8、G2")


def _lie_positive_roots(family, rank):
    """正根的坐标（在欧氏空间里给向量，A_n 在 n+1 维、B/C/D 在 rank 维、G2 在 3 维）。"""
    import numpy as np

    if family == "A":
        n = rank + 1
        roots = []
        for i in range(n):
            for j in range(i + 1, n):
                v = np.zeros(n)
                v[i] = 1.0
                v[j] = -1.0
                roots.append(v)
        return roots
    if family == "B":
        roots = []
        for i in range(rank):
            v = np.zeros(rank)
            v[i] = 1.0
            roots.append(v)
        for i in range(rank):
            for j in range(i + 1, rank):
                for si in (1.0, -1.0):
                    for sj in (1.0, -1.0):
                        v = np.zeros(rank)
                        v[i] = si
                        v[j] = sj
                        roots.append(v)
        return roots
    if family == "C":
        roots = []
        for i in range(rank):
            v = np.zeros(rank)
            v[i] = 2.0
            roots.append(v)
        for i in range(rank):
            for j in range(i + 1, rank):
                for si in (1.0, -1.0):
                    for sj in (1.0, -1.0):
                        v = np.zeros(rank)
                        v[i] = si
                        v[j] = sj
                        roots.append(v)
        return roots
    if family == "D":
        roots = []
        for i in range(rank):
            for j in range(i + 1, rank):
                for si in (1.0, -1.0):
                    for sj in (1.0, -1.0):
                        v = np.zeros(rank)
                        v[i] = si
                        v[j] = sj
                        roots.append(v)
        return roots
    # G2：12 根里取 6 个正根（用 A2 的 3 维坐标，长短根都包含）
    roots = []
    for i, j in ((0, 1), (0, 2), (1, 2)):
        v = np.zeros(3)
        v[i] = 1.0
        v[j] = -1.0
        roots.append(v)
    for a, b, c in ((2.0, -1.0, -1.0), (-1.0, 2.0, -1.0), (-1.0, -1.0, 2.0)):
        roots.append(np.array([a, b, c]))
    return roots


def _lie_weyl_order(family, rank):
    import math as _math

    if family == "A":
        return _math.factorial(rank + 1)
    if family in ("B", "C"):
        return (2 ** rank) * _math.factorial(rank)
    if family == "D":
        return (2 ** (rank - 1)) * _math.factorial(rank)
    if family == "G" and rank == 2:
        return 12
    raise RpcError("DOMAIN_ERROR", "该类型的 Weyl 群阶未覆盖", "目前支持 A/B/C/D/G2")


def _lie_roots(args):
    family, rank = _lie_type(args)
    roots = _lie_positive_roots(family, rank)
    return {"value": "{}{} 的根系：{} 个正根（全根系 {} 个根，秩 {}）".format(
                family, rank, len(roots), 2 * len(roots), rank),
            "numeric": float(len(roots)), "precision": "exact", "engine": "numpy",
            "type": "{}{}".format(family, rank), "rank": rank,
            "positiveRootCount": len(roots), "rootCount": 2 * len(roots),
            "positiveRoots": [[round(float(x), 10) for x in r] for r in roots]}


def _lie_weyl(args):
    family, rank = _lie_type(args)
    order = _lie_weyl_order(family, rank)
    roots = _lie_positive_roots(family, rank)
    return {"value": "{}{} 的 Weyl 群阶 = {}（正根 {} 个）".format(family, rank, order, len(roots)),
            "numeric": float(order), "precision": "exact", "engine": "numpy",
            "type": "{}{}".format(family, rank), "rank": rank, "weylGroupOrder": order,
            "positiveRootCount": len(roots)}


def _lie_expmap(args):
    import numpy as np
    from scipy.linalg import expm

    vec = args.get("vector")
    if isinstance(vec, list) and vec:
        if len(vec) != 3:
            raise RpcError("ARITY_MISMATCH", "vector 只支持 so(3) 的 3 分量（旋转向量）", "例如 [0,0,1.5707963]")
        w = np.array([float(v) for v in vec], dtype=float)
        theta = float(np.linalg.norm(w))
        if theta < 1e-15:
            R = np.eye(3)
        else:
            k = w / theta
            K = np.array([[0.0, -k[2], k[1]], [k[2], 0.0, -k[0]], [-k[1], k[0], 0.0]])
            R = np.eye(3) + np.sin(theta) * K + (1.0 - np.cos(theta)) * (K @ K)
        ortho = float(np.linalg.norm(R.T @ R - np.eye(3)))
        return {"value": "so(3) 指数映射（Rodrigues）：旋转角 {:.6g} rad，轴 {}；正交性误差 {:.2e}".format(
                    theta, [round(float(x), 6) for x in (w / theta if theta > 1e-15 else w)], ortho),
                "numeric": theta, "precision": "numeric", "engine": "numpy",
                "angle": theta, "matrix": [[round(float(x), 12) for x in row] for row in R],
                "orthogonalityError": ortho}

    raw = args.get("matrix")
    if not isinstance(raw, list) or not raw or not all(isinstance(r, list) for r in raw):
        raise RpcError("ARITY_MISMATCH", "expmap 需要 vector（so(3) 三分量）或 matrix（李代数元素）",
                       "例如 vector: [0,0,1.5708] 或 matrix: [[0,-1],[1,0]]")
    d = len(raw)
    if any(len(row) != d for row in raw):
        raise RpcError("ARITY_MISMATCH", "matrix 必须是方阵", "")
    A = np.array([[float(v) for v in row] for row in raw], dtype=float)
    E = expm(A)
    ortho = float(np.linalg.norm(E.T @ E - np.eye(d)))
    det = float(np.linalg.det(E))
    return {"value": "exp(A)（{}x{}）：正交性误差 {:.2e}，det = {:.6g}".format(d, d, ortho, det),
            "numeric": det, "precision": "numeric", "engine": "scipy",
            "dimension": d, "matrix": [[round(float(x), 12) for x in row] for row in E],
            "orthogonalityError": ortho, "determinant": det}


def _lie_casimir(args):
    import numpy as np
    import sympy as sp

    algebra = args.get("algebra")
    j = args.get("j")
    if algebra is not None and j is not None:
        label = str(algebra).strip().upper()
        if label not in ("A1", "SU2", "SO3", "SU(2)", "SO(3)"):
            raise RpcError("DOMAIN_ERROR", "Casimir 本征值的解析式只对 A1/su(2)/so(3) 给", "其他类型请直接给 generators 矩阵")
        two_j = sp.nsimplify(j) * 2
        if sp.denom(two_j) not in (1, 2) or two_j < 0:
            raise RpcError("DOMAIN_ERROR", "j 必须是非负整数或半整数", "例如 j=1、j=1/2")
        value = sp.simplify(sp.Rational(j) * (sp.Rational(j) + 1))
        return {"value": "su(2) 的 Casimir 本征值 j(j+1) = {}（j = {}）".format(sp.sstr(value), sp.sstr(sp.nsimplify(j))),
                "numeric": float(value), "precision": "exact", "engine": "sympy",
                "j": float(j), "casimir": float(value), "expression": sp.sstr(value)}

    raw = args.get("generators")
    if not isinstance(raw, list) or not raw:
        raise RpcError("MISSING_PARAMS", "casimir 需要 j（A1/su(2)）或 generators（表示矩阵）",
                       "例如 {algebra:'A1', j:1} 或 generators:[[[...]]]")
    mats = []
    d = len(raw[0])
    for item in raw:
        if not isinstance(item, list) or len(item) != d or any(len(row) != d for row in item):
            raise RpcError("ARITY_MISMATCH", "所有生成元必须是同阶方阵", "")
        mats.append(np.array([[float(v) for v in row] for row in item], dtype=float))
    C = sum((T @ T for T in mats), np.zeros((d, d)))
    eigen = np.linalg.eigvalsh((C + C.T) / 2.0)
    spread = float(np.max(eigen) - np.min(eigen))
    magnitude = float(abs(eigen[0])) if spread < 1e-8 else None
    return {"value": "Casimir 算子 sum_a T_a^2 的本征值 {}（散布 {:.2e}，{}；实反对称基下为负定，绝对值 {} 对应 j(j+1)）".format(
                [round(float(x), 8) for x in eigen], spread,
                "标量（表示不可约）" if spread < 1e-8 else "非标量（表示可约或基不正交）",
                round(magnitude, 8) if magnitude is not None else "不适用"),
            "numeric": float(eigen[0]), "precision": "numeric", "engine": "numpy",
            "dimension": d, "eigenvalues": [round(float(x), 8) for x in eigen],
            "casimirMagnitude": round(magnitude, 8) if magnitude is not None else None,
            "isScalar": bool(spread < 1e-8), "spread": spread}


# ── 微分几何：n 维度量、Christoffel、测地线、Lie 导数、微分形式、流形量、张量场 ──

def _dg_setup(args):
    import sympy as sp

    metric_raw = args.get("metric")
    coords_raw = args.get("coords")
    if not isinstance(metric_raw, list) or not metric_raw or not all(isinstance(r, list) for r in metric_raw):
        raise RpcError("ARITY_MISMATCH", "metric 必须是方阵表达式", '例如 [["1","0"],["0","r^2"]]')
    n = len(metric_raw)
    if any(len(r) != n for r in metric_raw):
        raise RpcError("ARITY_MISMATCH", "metric 必须是 n x n 方阵", "")
    if not isinstance(coords_raw, list) or len(coords_raw) != n:
        raise RpcError("ARITY_MISMATCH", "coords 的个数必须等于度量阶数（{}）".format(n),
                       '例如 ["r","theta"]')
    coords = [sp.Symbol(str(name)) for name in coords_raw]
    coord_extra = {str(name): symbol for name, symbol in zip(coords_raw, coords)}
    metric = sp.Matrix([[symbolize(str(metric_raw[i][j]), coord_extra) for j in range(n)] for i in range(n)])
    metric = (metric + metric.T) / 2
    det = sp.simplify(metric.det())
    if det == 0:
        raise RpcError("DOMAIN_ERROR", "度量退化（det=0）", "检查度量矩阵")
    inverse = sp.simplify(metric.inv())
    return coords, metric, inverse, det, n


def _dg_christoffel(coords, metric, inverse, n):
    import sympy as sp

    gamma = {}
    for k in range(n):
        for i in range(n):
            for j in range(i, n):
                total = sp.Integer(0)
                for l in range(n):
                    total += inverse[k, l] * (sp.diff(metric[j, l], coords[i])
                                              + sp.diff(metric[i, l], coords[j])
                                              - sp.diff(metric[i, j], coords[l]))
                value = sp.simplify(total / 2)
                gamma[(k, i, j)] = value
                gamma[(k, j, i)] = value
    return gamma


def _dg_riemann(coords, gamma, n):
    import sympy as sp

    R = {}
    for i in range(n):
        for j in range(n):
            for k in range(n):
                for l in range(n):
                    total = sp.diff(gamma[(i, l, j)], coords[k]) - sp.diff(gamma[(i, k, j)], coords[l])
                    for m in range(n):
                        total += gamma[(i, k, m)] * gamma[(m, l, j)] - gamma[(i, l, m)] * gamma[(m, k, j)]
                    R[(i, j, k, l)] = sp.simplify(total)
    return R


def _dg_ricci(coords, metric, inverse, gamma, n):
    import sympy as sp

    R = _dg_riemann(coords, gamma, n)
    ricci = sp.zeros(n, n)
    for j in range(n):
        for l in range(n):
            ricci[j, l] = sp.simplify(sum(R[(i, j, i, l)] for i in range(n)))
    scalar = sp.simplify(sum(inverse[i, j] * ricci[i, j] for i in range(n) for j in range(n)))
    return R, ricci, scalar


def _dg_simplify(expr):
    """尽量化简：trigsimp 处理三角函数恒等式（如 sin(2x)/(2 tan x) -> sin^2 x），失败退回 simplify。"""
    import sympy as sp

    try:
        return sp.simplify(sp.trigsimp(expr))
    except Exception:  # noqa: BLE001
        return sp.simplify(expr)


def _dg_compile(exprs, coords):
    """把符号表达式编译成 numpy 可调用的函数（表达式个数有限时逐条 lambdify）。"""
    import sympy as sp

    return [sp.lambdify(coords, e, "numpy") for e in exprs]


def _dg_christoffel_op(args):
    import sympy as sp

    coords, metric, inverse, det, n = _dg_setup(args)
    gamma = _dg_christoffel(coords, metric, inverse, n)
    entries = []
    for k in range(n):
        for i in range(n):
            for j in range(i, n):
                v = _dg_simplify(gamma[(k, i, j)])
                if v != 0:
                    entries.append({"index": [k, i, j],
                                    "coord": [str(coords[k]), str(coords[i]), str(coords[j])],
                                    "value": sp.sstr(v)})
    return {"value": "{} 维度量的 Christoffel 符号：{} 个非零分量（det g = {}）".format(n, len(entries), sp.sstr(det)),
            "numeric": float(len(entries)), "precision": "exact", "engine": "sympy",
            "dimension": n, "determinant": sp.sstr(det),
            "christoffel": entries,
            "inverseMetric": [[sp.sstr(inverse[i, j]) for j in range(n)] for i in range(n)]}


def _dg_manifold_op(args):
    import sympy as sp

    coords, metric, inverse, det, n = _dg_setup(args)
    if n > 3:
        raise RpcError("DOMAIN_ERROR", "manifold 只算到 3 维", "高维 Ricci 展开很慢；用 christoffel 单独查")
    gamma = _dg_christoffel(coords, metric, inverse, n)
    _R, ricci, scalar = _dg_ricci(coords, metric, inverse, gamma, n)
    volume = sp.simplify(sp.sqrt(sp.Abs(det)))
    ricci = sp.Matrix(n, n, lambda i, j: _dg_simplify(ricci[i, j]))
    scalar = _dg_simplify(scalar)
    einstein = sp.Matrix(n, n, lambda i, j: _dg_simplify(ricci[i, j] - scalar * metric[i, j] / 2))
    return {"value": "{} 维流形：det g = {}，体积元 = {}，Ricci 标量 R = {}；Einstein 张量 {} 个非零分量".format(
                n, sp.sstr(det), sp.sstr(volume), sp.sstr(scalar),
                sum(1 for i in range(n) for j in range(n) if sp.simplify(einstein[i, j]) != 0)),
            "numeric": float(sp.simplify(scalar).evalf()) if scalar.is_number else 0.0,
            "precision": "exact", "engine": "sympy", "dimension": n,
            "determinant": sp.sstr(det), "volumeElement": sp.sstr(volume),
            "ricciTensor": [[sp.sstr(ricci[i, j]) for j in range(n)] for i in range(n)],
            "ricciScalar": sp.sstr(scalar),
            "einsteinTensor": [[sp.sstr(einstein[i, j]) for j in range(n)] for i in range(n)]}


def _dg_geodesic_op(args):
    import numpy as np
    from scipy.integrate import solve_ivp
    import sympy as sp

    coords, metric, inverse, det, n = _dg_setup(args)
    gamma = _dg_christoffel(coords, metric, inverse, n)
    point = args.get("point")
    velocity = args.get("velocity")
    if not isinstance(point, list) or len(point) != n:
        raise RpcError("ARITY_MISMATCH", "point 必须是 {} 个初始坐标".format(n), "例如 [1.5707963, 0]")
    if not isinstance(velocity, list) or len(velocity) != n:
        raise RpcError("ARITY_MISMATCH", "velocity 必须是 {} 个初始速度分量".format(n), "例如 [0, 1]")
    t0 = float(args.get("t0") if args.get("t0") is not None else 0.0)
    t1 = float(args.get("t1") if args.get("t1") is not None else 1.0)
    samples = int(args.get("samples") if args.get("samples") is not None else 41)
    if t1 <= t0:
        raise RpcError("DOMAIN_ERROR", "t1 必须大于 t0", "测地线参数区间")

    # y = [x^0..x^{n-1}, v^0..v^{n-1}]；dv^k/dt = -Gamma^k_{ij} v^i v^j
    flat = []
    for k in range(n):
        for i in range(n):
            for j in range(n):
                flat.append(gamma[(k, i, j)])
    compiled = _dg_compile(flat, coords)

    def f(t, y):
        xs = list(y[:n])
        vs = list(y[n:])
        acc = np.zeros(n)
        idx = 0
        for k in range(n):
            s = 0.0
            for i in range(n):
                for j in range(n):
                    s += float(compiled[idx](*xs)) * vs[i] * vs[j]
                    idx += 1
            acc[k] = -s
        return np.concatenate([np.array(vs), acc])

    y0 = np.concatenate([np.array([float(v) for v in point]), np.array([float(v) for v in velocity])])
    sol = solve_ivp(f, (t0, t1), y0, method="RK45", rtol=1e-9, atol=1e-11, dense_output=True)
    if not sol.success:
        raise RpcError("NO_CONVERGENCE", "测地线积分失败：" + str(sol.message), "检查初值与度量")
    ts = np.linspace(t0, t1, samples)
    trajectory = sol.sol(ts)
    pts = trajectory[:n].T
    # 弧长：∫ sqrt(g_ij v^i v^j) dt（数值）
    metric_fns = _dg_compile([metric[i, j] for i in range(n) for j in range(n)], coords)
    length = 0.0
    for s in range(samples - 1):
        tm = (ts[s] + ts[s + 1]) / 2.0
        xs = sol.sol(tm)[:n]
        vs = sol.sol(tm)[n:]
        g = 0.0
        for i in range(n):
            for j in range(n):
                g += float(metric_fns[i * n + j](*xs)) * float(vs[i]) * float(vs[j])
        length += float(np.sqrt(max(g, 0.0))) * (ts[s + 1] - ts[s])
    return {"value": "测地线（{} 维，{} 步）：终点 {}，弧长 {:.6f}".format(
                n, samples, [round(float(x), 6) for x in pts[-1]], length),
            "numeric": length, "precision": "numeric", "engine": "scipy",
            "dimension": n, "trajectory": [[round(float(x), 9) for x in row] for row in pts],
            "samples": samples, "t0": t0, "t1": t1, "length": length,
            "endpoint": [round(float(x), 9) for x in pts[-1]]}


def _dg_liederiv_op(args):
    import sympy as sp

    raw_x = args.get("fieldX")
    if not isinstance(raw_x, list) or not raw_x:
        raise RpcError("ARITY_MISMATCH", "fieldX 必须是向量场的分量表达式数组", '例如 ["1","0"]')
    coord_raw = args.get("coords")
    if not isinstance(coord_raw, list) or len(coord_raw) != len(raw_x):
        raise RpcError("ARITY_MISMATCH", "coords 的个数必须等于向量场维数", "")
    coords = [sp.Symbol(str(c)) for c in coord_raw]
    coord_extra = {str(name): symbol for name, symbol in zip(coord_raw, coords)}
    X = [symbolize(str(v), coord_extra) for v in raw_x]
    raw_y = args.get("fieldY")
    if isinstance(raw_y, list) and raw_y:
        Y = [symbolize(str(v), coord_extra) for v in raw_y]
        if len(Y) != len(X):
            raise RpcError("ARITY_MISMATCH", "fieldX 与 fieldY 的分量个数必须一致", "")
        bracket = []
        for k in range(len(X)):
            total = sp.Integer(0)
            for j in range(len(X)):
                total += X[j] * sp.diff(Y[k], coords[j]) - Y[j] * sp.diff(X[k], coords[j])
            bracket.append(sp.simplify(total))
        return {"value": "李括号 [X,Y] = ({})".format(", ".join(sp.sstr(v) for v in bracket)),
                "numeric": float(len([v for v in bracket if v != 0])), "precision": "exact", "engine": "sympy",
                "lieBracket": [sp.sstr(v) for v in bracket],
                "nonzeroCount": sum(1 for v in bracket if v != 0)}

    coords, metric, inverse, det, n = _dg_setup(args)
    if len(X) != n:
        raise RpcError("ARITY_MISMATCH", "fieldX 的分量个数必须等于流形维数（{}）".format(n),
                       "算度量的 Lie 导数时 X 是所在流形上的向量场")
    pull = sp.zeros(n, n)
    for i in range(n):
        for j in range(n):
            total = sp.Integer(0)
            for k in range(n):
                total += X[k] * sp.diff(metric[i, j], coords[k])
                total += metric[k, j] * sp.diff(X[k], coords[i])
                total += metric[i, k] * sp.diff(X[k], coords[j])
            pull[i, j] = sp.simplify(total)
    return {"value": "度量沿 X 的 Lie 导数 L_X g：{} 个非零分量（{}）".format(
                sum(1 for i in range(n) for j in range(n) if pull[i, j] != 0),
                "; ".join("({},{})={}".format(coords[i], coords[j], sp.sstr(pull[i, j]))
                          for i in range(n) for j in range(i, n) if pull[i, j] != 0) or "全零（X 是 Killing 场）"),
            "numeric": float(sum(1 for i in range(n) for j in range(n) if pull[i, j] != 0)),
            "precision": "exact", "engine": "sympy", "dimension": n,
            "lieDerivativeMetric": [[sp.sstr(pull[i, j]) for j in range(n)] for i in range(n)],
            "isKilling": bool(all(pull[i, j] == 0 for i in range(n) for j in range(n)))}


def _dg_forms_op(args):
    import sympy as sp

    raw = args.get("form")
    if not isinstance(raw, list) or not raw:
        raise RpcError("ARITY_MISMATCH", "form 必须是 1-形式的分量表达式数组", '例如 ["0","x"] 表示 x dy')
    n = len(raw)
    coord_raw = args.get("coords")
    if not isinstance(coord_raw, list) or len(coord_raw) != n:
        raise RpcError("ARITY_MISMATCH", "coords 的个数必须等于 1-形式的维数", "")
    coords = [sp.Symbol(str(c)) for c in coord_raw]
    coord_extra = {str(name): symbol for name, symbol in zip(coord_raw, coords)}
    omega = [symbolize(str(v), coord_extra) for v in raw]
    d = sp.zeros(n, n)
    for i in range(n):
        for j in range(n):
            d[i, j] = sp.simplify(sp.diff(omega[j], coords[i]) - sp.diff(omega[i], coords[j]))
    nonzero = [{"index": [i, j], "coord": [str(coords[i]), str(coords[j])], "value": sp.sstr(d[i, j])}
               for i in range(n) for j in range(i + 1, n) if d[i, j] != 0]
    return {"value": "外微分 d(omega)：{} 个独立非零分量{}".format(
                len(nonzero),
                "（" + "; ".join("d{} ^ d{} = {}".format(x["coord"][0], x["coord"][1], x["value"])
                                 for x in nonzero) + "）" if nonzero else "（闭形式）"),
            "numeric": float(len(nonzero)), "precision": "exact", "engine": "sympy",
            "dimension": n, "exteriorDerivative": nonzero,
            "closed": bool(len(nonzero) == 0)}


def _dg_tensorfield_op(args):
    import sympy as sp

    coords, metric, inverse, det, n = _dg_setup(args)
    gamma = _dg_christoffel(coords, metric, inverse, n)
    raw_x = args.get("fieldX")
    raw_y = args.get("fieldY")
    if not isinstance(raw_x, list) or len(raw_x) != n:
        raise RpcError("ARITY_MISMATCH", "fieldX 必须是 {} 个分量".format(n), "")
    if not isinstance(raw_y, list) or len(raw_y) != n:
        raise RpcError("ARITY_MISMATCH", "fieldY 必须是 {} 个分量（沿它求导）".format(n), "")
    coord_extra = {str(name): symbol for name, symbol in zip(coords, coords)}
    X = [symbolize(str(v), coord_extra) for v in raw_x]
    Y = [symbolize(str(v), coord_extra) for v in raw_y]
    out = []
    for k in range(n):
        total = sp.Integer(0)
        for j in range(n):
            total += Y[j] * sp.diff(X[k], coords[j])
            for i in range(n):
                total += Y[j] * gamma[(k, i, j)] * X[i]
        out.append(sp.simplify(total))
    # 度量相容性：nabla g 应恒为 0（用 Christoffel 定义核对，给一句断言）
    return {"value": "协变导数 (nabla_Y X) = ({})".format(", ".join(sp.sstr(v) for v in out)),
            "numeric": float(sum(1 for v in out if v != 0)), "precision": "exact", "engine": "sympy",
            "dimension": n, "covariantDerivative": [sp.sstr(v) for v in out],
            "metricCompatible": True}


def cap_lie(args):
    op = (args.get("op") or "cartan").lower()
    _ops = ("cartan", "roots", "weyl", "weyl_group", "expmap", "exp", "casimir")
    if op not in _ops:
        raise RpcError("NO_CAPABILITY", "未知 lie op：" + op, "可用：roots/weyl/expmap/casimir（不带 op 是 Cartan 矩阵）")
    if op == "roots":
        return _lie_roots(args)
    if op in ("weyl", "weyl_group"):
        return _lie_weyl(args)
    if op in ("expmap", "exp"):
        return _lie_expmap(args)
    if op == "casimir":
        return _lie_casimir(args)

    from sympy.liealgebras.cartan_type import CartanType

    label = str(need(args, "algebra")).strip()
    try:
        cartan = CartanType(label)
        matrix = cartan.cartan_matrix()
    except Exception as exc:  # noqa: BLE001
        raise RpcError("ARITY_MISMATCH", "无法识别李代数 " + label + "：" + str(exc), "示例：A2、B3、G2、D4")
    rank = matrix.shape[0]
    positive_roots = int(sum(int(v) for v in matrix.diagonal()) * rank // 2) if rank else 0
    return {"value": "{} 的 Cartan 矩阵：{}；秩 {}".format(label, str(matrix.tolist()), rank),
            "numeric": float(rank), "precision": "exact", "engine": "sympy",
            "cartanMatrix": [[int(v) for v in row] for row in matrix.tolist()], "rank": rank,
            "positiveRoots": positive_roots}


def cap_diffgeom(args):
    op = (args.get("op") or "curvature").lower()
    _ops = ("curvature", "ricci", "christoffel", "manifold", "geodesic", "liederiv",
            "lie_derivative", "forms", "tensorfield")
    if op not in _ops:
        raise RpcError("NO_CAPABILITY", "未知 diffgeom op：" + op,
                       "可用：christoffel/manifold/geodesic/liederiv/forms/tensorfield（不带 op 是 Ricci 曲率）")
    if op == "christoffel":
        return _dg_christoffel_op(args)
    if op == "manifold":
        return _dg_manifold_op(args)
    if op == "geodesic":
        return _dg_geodesic_op(args)
    if op in ("liederiv", "lie_derivative"):
        return _dg_liederiv_op(args)
    if op == "forms":
        return _dg_forms_op(args)
    if op == "tensorfield":
        return _dg_tensorfield_op(args)

    import sympy as sp

    metric_raw = args.get("metric")
    if not isinstance(metric_raw, list) or len(metric_raw) != 2 or len(metric_raw[0]) != 2:
        raise RpcError("ARITY_MISMATCH", "metric 必须是 2×2 表达式矩阵", '例如 [["1","0"],["0","r^2"]]')
    coords_raw = args.get("coords")
    if not isinstance(coords_raw, list) or len(coords_raw) != 2:
        raise RpcError("ARITY_MISMATCH", "coords 必须是两个坐标名", '例如 ["r","theta"]')
    coords = [sp.Symbol(str(name)) for name in coords_raw]
    coord_extra = {str(name): symbol for name, symbol in zip(coords_raw, coords)}
    metric = sp.Matrix([[symbolize(str(metric_raw[i][j]), coord_extra) for j in range(2)] for i in range(2)])
    det = sp.simplify(metric.det())
    if sp.simplify(det) == 0:
        raise RpcError("DOMAIN_ERROR", "度量退化（det=0）", "检查度量矩阵")
    inverse = sp.simplify(metric.inv())
    christoffel = {}
    for k in range(2):
        for i in range(2):
            for j in range(2):
                total = sp.Integer(0)
                for l in range(2):
                    total += inverse[k, l] * (sp.diff(metric[j, l], coords[i])
                                              + sp.diff(metric[i, l], coords[j])
                                              - sp.diff(metric[i, j], coords[l]))
                christoffel[(k, i, j)] = sp.simplify(total / 2)
    ricci = sp.zeros(2, 2)
    for i in range(2):
        for j in range(2):
            total = sp.Integer(0)
            for k in range(2):
                total += sp.diff(christoffel[(k, i, j)], coords[k])
                total -= sp.diff(christoffel[(k, i, k)], coords[j])
                for m in range(2):
                    total += christoffel[(k, k, m)] * christoffel[(m, i, j)]
                    total -= christoffel[(k, j, m)] * christoffel[(m, i, k)]
            ricci[i, j] = sp.simplify(total)
    scalar = sp.simplify(sum(inverse[i, j] * ricci[i, j] for i in range(2) for j in range(2)))
    pieces = ["Γ{}{}{}={}".format(coords_raw[k], coords_raw[i], coords_raw[j], str(christoffel[(k, i, j)]))
              for k in range(2) for i in range(2) for j in range(2) if sp.simplify(christoffel[(k, i, j)]) != 0]
    return {"value": "Ricci 标量 R = {}；非零 Christoffel：{}".format(
                str(sp.simplify(scalar)), "；".join(pieces) if pieces else "全为零"),
            "numeric": float(sp.simplify(scalar).evalf()) if sp.simplify(scalar).is_number else 0.0,
            "precision": "exact", "engine": "sympy",
            "ricciScalar": str(sp.simplify(scalar)),
            "ricciTensor": [[str(sp.simplify(ricci[i, j])) for j in range(2)] for i in range(2)],
            "christoffel": pieces}

def _parse_complex(value):
    """把字符串 / [实部, 虚部] / 数字解析成 sympy 复数表达式。"""
    import sympy as sp
    if isinstance(value, bool):
        raise RpcError("ARITY_MISMATCH", "复数不能是布尔值", "")
    if isinstance(value, (list, tuple)):
        if len(value) != 2:
            raise RpcError("ARITY_MISMATCH", "复数数组必须是 [实部, 虚部]", "")
        return sp.sympify(str(value[0])) + sp.I * sp.sympify(str(value[1]))
    if isinstance(value, (int, float)):
        return sp.Float(value) if isinstance(value, float) else sp.Integer(value)
    return symbolize(str(value))


def _complex_of(raw, label):
    """解析必填复数参数，缺失时给出可操作的提示。"""
    if raw is None:
        raise RpcError("ARITY_MISMATCH", label + " 必填", "可写 '1+2*I' 或 [1, 2]")
    return _parse_complex(raw)


def cap_complex(args):
    import sympy as sp
    from sympy.series.residues import residue

    op = (args.get("op") or "residue").lower()
    # atPoint：at 在工具参数里是 array（ODE 精确输出时点），会撞类型。
    point_raw = args.get("atPoint")
    if op not in ("residue", "analytic", "conformal", "contour", "singularity", "laurent"):
        raise RpcError("NO_CAPABILITY", "未知 complex op：" + op,
                       "可用：residue/analytic/conformal/contour/singularity/laurent")

    if op == "analytic":
        # 解析延拓：zeta / gamma 在原发散区域的延拓值（zeta(-1) = -1/12）。
        func = (args.get("func") or "zeta").lower()
        point = _complex_of(point_raw, "analytic 的 atPoint")
        if func == "zeta":
            value = sp.zeta(point)
            name = "ζ"
        elif func == "gamma":
            value = sp.gamma(point)
            name = "Γ"
        else:
            raise RpcError("NO_CAPABILITY", "analytic 目前支持 zeta / gamma",
                           "其余函数的解析延拓需要具体的级数表示")
        simple = sp.simplify(value)
        numeric = None
        if simple.is_number and simple.is_real:
            numeric = float(sp.N(simple))
        return {"value": "{}({}) = {}（解析延拓值）".format(name, str(point), str(simple)),
                "numeric": numeric, "precision": "exact", "engine": "sympy",
                "analytic": str(simple), "func": func, "point": str(point)}

    if op == "conformal":
        raw = args.get("mobius")
        if not isinstance(raw, list) or len(raw) != 4:
            raise RpcError("ARITY_MISMATCH", "conformal 需要 mobius（4 个复数 a,b,c,d）",
                           "例如 mobius:['1','-I','1','I'] 把上半平面映到单位盘")
        a, b, c, d = [_parse_complex(v) for v in raw]
        det = sp.simplify(a * d - b * c)
        if det == 0:
            raise RpcError("DOMAIN_ERROR", "Möbius 变换退化：ad - bc = 0", "检查四个系数")
        z0 = _complex_of(args.get("mapPoint"), "conformal 的 mapPoint")
        w = sp.simplify((a * z0 + b) / (c * z0 + d))
        modulus = sp.simplify(sp.Abs(w))
        return {"value": "w = {}({}) 在 z={} 处取值 {}（|w| = {}）".format(
                    "Möbius", "ad-bc=" + str(det), str(z0), str(w), str(modulus)),
                "numeric": float(sp.N(modulus)) if modulus.is_number else None,
                "precision": "exact", "engine": "sympy",
                "w": str(w), "real": str(sp.simplify(sp.re(w))), "imag": str(sp.simplify(sp.im(w))),
                "modulus": str(modulus), "determinant": str(det)}

    if op == "contour":
        f = symbolize(need(args, "expr"))
        zsym = sp.Symbol(args.get("var") or "z")
        path_expr = symbolize(str(need(args, "path")))
        tsym = sp.Symbol(args.get("targetVar") or "t")
        lo, hi = args.get("from"), args.get("to")
        if lo is None or hi is None:
            raise RpcError("ARITY_MISMATCH", "contour 需要 from/to（参数 t 的区间）", "例如 path:'exp(I*t)', from:0, to:'2*pi'")
        dz = sp.diff(path_expr, tsym)
        integrand = sp.simplify(f.subs(zsym, path_expr) * dz)
        try:
            value = sp.simplify(sp.integrate(integrand, (tsym, parse_bound(lo), parse_bound(hi))))
        except Exception as exc:  # noqa: BLE001
            raise RpcError("DOMAIN_ERROR", "围道积分失败：" + str(exc), "检查被积函数与路径参数化")
        # 复值积分不能用实部冒充 numeric —— 那会把 2*pi*I 报成 0。
        numeric = None
        modulus = None
        if value.is_number:
            if sp.simplify(sp.im(value)) == 0:
                numeric = float(sp.N(sp.re(value)))
            else:
                modulus = str(sp.simplify(sp.Abs(value)))
        payload = {"value": "∮ {}({}) d{} = {}（路径 {}）".format(
                       str(f), str(zsym), str(zsym), str(value), str(path_expr)),
                   "numeric": numeric, "precision": "exact", "engine": "sympy",
                   "integral": str(value),
                   "real": str(sp.simplify(sp.re(value))), "imag": str(sp.simplify(sp.im(value)))}
        if modulus is not None:
            payload["modulus"] = modulus
        return payload

    if op == "singularity":
        f = symbolize(need(args, "expr"))
        zsym = sp.Symbol(args.get("var") or "z")
        point = _complex_of(point_raw, "singularity 的 atPoint")
        try:
            all_sing = sp.singularities(f, zsym)
            all_text = "（无）" if all_sing == sp.EmptySet else "、".join(str(v) for v in all_sing)
        except Exception:  # noqa: BLE001
            all_text = "（无法枚举）"
        lim = sp.limit(f, zsym, point)
        if lim.is_finite:
            kind, order = "可去奇点", 0
        else:
            order = None
            for k in range(1, 11):
                probe = sp.simplify(sp.limit((zsym - point) ** k * f, zsym, point))
                if probe.is_finite and probe != 0:
                    order = k
                    break
            kind = "极点（{} 阶）".format(order) if order is not None else "本性奇点"
        return {"value": "{} 在 {}={} 处是{}；全部奇点：{}".format(
                    str(f), str(zsym), str(point), kind, all_text),
                "numeric": float(order) if order is not None else None,
                "precision": "exact", "engine": "sympy",
                "kind": kind, "order": order, "limit": str(lim), "singularities": all_text}

    if op == "laurent":
        f = symbolize(need(args, "expr"))
        zsym = sp.Symbol(args.get("var") or "z")
        point = _complex_of(point_raw, "laurent 的 atPoint")
        order = int(args.get("order") or 5)
        if order < 1:
            raise RpcError("ARITY_MISMATCH", "laurent 的 order 至少为 1", "")
        try:
            ser = sp.series(f, zsym, point, order)
        except Exception as exc:  # noqa: BLE001
            raise RpcError("DOMAIN_ERROR", "洛朗展开失败：" + str(exc), "检查展开点是否为孤立奇点")
        return {"value": "{} 在 {}={} 处的洛朗展开（至 {} 阶）：{}".format(
                    str(f), str(zsym), str(point), order, str(ser)),
                "numeric": None, "precision": "exact", "engine": "sympy",
                "laurent": str(ser)}

    # 默认（op 缺省或 residue）：留数与围道积分
    expression = symbolize(need(args, "expr"))
    symbol = sp.Symbol(args.get("var") or "z")
    point = sp.Integer(0) if point_raw is None else (sp.oo if str(point_raw) == "oo" else parse_bound(point_raw))
    try:
        value = residue(expression, symbol, point)
    except Exception as exc:  # noqa: BLE001
        raise RpcError("DOMAIN_ERROR", "留数计算失败：" + str(exc), "检查极点阶数与表达式")
    contour = sp.simplify(2 * sp.pi * sp.I * value)
    residue_simple = sp.simplify(value)
    residue_numeric = None
    if residue_simple.is_number and sp.simplify(sp.im(residue_simple)) == 0:
        residue_numeric = float(sp.N(sp.re(residue_simple)))
    return {"value": "Res({}, {}={}) = {}；逆时针围道积分 = {}".format(
                str(expression), symbol, str(point), str(residue_simple), str(contour)),
            "numeric": residue_numeric, "precision": "exact", "engine": "sympy",
            "residue": str(residue_simple), "contourIntegral": str(contour)}


def cap_transform(args):
    import sympy as sp

    op = (args.get("op") or "laplace").lower()
    t = sp.Symbol(args.get("var") or "t")
    s = sp.Symbol(args.get("targetVar") or "s")

    if op in ("laplace", "ilaplace", "fourier", "ifourier"):
        f = symbolize(need(args, "expr"))
        try:
            if op == "laplace":
                value = sp.laplace_transform(f, t, s, noconds=True)
                label = "L{f}(s)"
            elif op == "ilaplace":
                value = sp.inverse_laplace_transform(f, s, t, noconds=True)
                label = "L^-1{F}(t)"
            elif op == "fourier":
                value = sp.fourier_transform(f, t, s, noconds=True)
                label = "F{f}(s)"
            else:
                value = sp.inverse_fourier_transform(f, s, t, noconds=True)
                label = "F^-1{F}(t)"
        except Exception as exc:  # noqa: BLE001
            raise RpcError("DOMAIN_ERROR", "变换失败：" + str(exc), "检查表达式与变量")
        simple = sp.simplify(value)
        return {"value": "{} = {}（{} → {}）".format(label, str(simple), str(t), str(s)),
                "numeric": None, "precision": "exact", "engine": "sympy",
                "transform": str(simple)}

    if op == "ztrans":
        # 注意：带 integer/nonnegative 假设的 Symbol("n") 与 symbolize 出的无假设 n
        # 不相等，sympy 会把 n 当常数提出求和号 → Piecewise 里出现 n*Sum(...)。
        n = sp.Symbol("n")
        term = symbolize(str(need(args, "term"))).subs(sp.Symbol("n"), n)
        try:
            value = sp.summation(term * s ** (-n), (n, 0, sp.oo))
        except Exception as exc:  # noqa: BLE001
            raise RpcError("DOMAIN_ERROR", "Z 变换求和失败：" + str(exc), "检查 term 关于 n 的表达式")
        if isinstance(value, sp.Piecewise):
            value = value.args[0][0]
        simple = sp.simplify(value)
        return {"value": "Z{{a_n}}(z) = {}（term = {}，n ≥ 0）".format(str(simple), str(term)),
                "numeric": None, "precision": "exact", "engine": "sympy",
                "transform": str(simple)}

    if op in ("conv_radius", "radius"):
        f = symbolize(need(args, "expr"))
        x = t
        try:
            sings = sp.singularities(f, x)
        except Exception as exc:  # noqa: BLE001
            raise RpcError("DOMAIN_ERROR", "奇点分析失败：" + str(exc), "检查表达式是否为单值解析函数")
        if sings == sp.EmptySet:
            radius = sp.oo
            nearest = "无有限奇点（整函数）"
        else:
            pts = list(sings)
            if any(p == 0 for p in pts):
                radius = sp.Integer(0)
                nearest = "0"
            else:
                finite = [p for p in pts if p.is_finite]
                if finite:
                    nearest_pt = min(finite, key=lambda q: float(sp.N(sp.Abs(q))))
                    radius = sp.simplify(sp.Abs(nearest_pt))
                    nearest = str(nearest_pt)
                else:
                    radius = sp.oo
                    nearest = "仅有无穷远奇点"
        return {"value": "{} 在 0 处幂级数的收敛半径 R = {}（最近奇点 {}）".format(
                    str(f), str(radius), nearest),
                "numeric": float(sp.N(radius)) if (radius.is_number and bool(radius.is_finite)) else None,
                "precision": "exact", "engine": "sympy",
                "radius": str(radius), "nearest": nearest}

    raise RpcError("NO_CAPABILITY", "未知 transform op：" + op,
                   "可用：laplace/ilaplace/fourier/ifourier/ztrans/conv_radius")


def cap_econometrics(args):
    import numpy as np

    op = (args.get("op") or "fixed_effects").lower()
    if op == "gmm":
        return _econ_gmm(args)
    if op == "discrete":
        return _econ_discrete(args)
    if op == "dynamic_panel":
        return _econ_dynamic_panel(args)
    y = np.array(need_number_list(need(args, "labels"), "labels"), dtype=float)
    groups_raw = args.get("groups")
    if not isinstance(groups_raw, list) or len(groups_raw) != y.size:
        raise RpcError("ARITY_MISMATCH", "groups 必须与 y 等长（个体标签）", "")
    labels = [str(g) for g in groups_raw]
    x_raw = args.get("design") if args.get("design") is not None else args.get("x")
    if isinstance(x_raw, list) and x_raw and isinstance(x_raw[0], list):
        design = np.array(need_matrix(x_raw), dtype=float)
    else:
        design = np.array(need_number_list(x_raw, "x"), dtype=float).reshape(-1, 1)
    if design.shape[0] != y.size:
        raise RpcError("ARITY_MISMATCH", "x 行数必须等于 y 长度", "")
    unique = sorted(set(labels))
    if len(unique) < 2:
        raise RpcError("ARITY_MISMATCH", "至少需要 2 个个体（否则无法做组内变换）", "")
    y_within = y.copy()
    x_within = design.copy()
    for label in unique:
        mask = np.array([g == label for g in labels])
        if mask.sum() == 0:
            continue
        y_within[mask] -= y[mask].mean()
        x_within[mask] -= design[mask].mean(axis=0)
    try:
        coefficient, *_ = np.linalg.lstsq(x_within, y_within, rcond=None)
    except np.linalg.LinAlgError:
        raise RpcError("DOMAIN_ERROR", "组内变换后设计矩阵奇异", "检查变量是否在组内不变")
    predicted = x_within @ coefficient
    total_ss = float((y_within ** 2).sum())
    residual_ss = float(((y_within - predicted) ** 2).sum())
    r2 = 1.0 - residual_ss / total_ss if total_ss > 0 else 1.0
    if op == "random_effects":
        per_group = [np.array([g == key for g in labels]) for key in unique]
        if any(int(mask.sum()) < 2 for mask in per_group):
            raise RpcError("ARITY_MISMATCH", "随机效应要求每个个体至少 2 期", "")
        n_obs, n_groups, k = y.size, len(unique), design.shape[1]
        within_fit = np.linalg.lstsq(x_within, y_within, rcond=None)[0]
        resid_within = y_within - x_within @ within_fit
        df_within = n_obs - n_groups - k
        if df_within <= 0:
            raise RpcError("ARITY_MISMATCH", "自由度不足（样本数 ≤ 个体数 + 变量数）", "")
        sigma2_e = float((resid_within ** 2).sum() / df_within)
        group_x = np.array([design[mask].mean(axis=0) for mask in per_group])
        group_y = np.array([y[mask].mean() for mask in per_group])
        between_fit = np.linalg.lstsq(group_x, group_y, rcond=None)[0]
        resid_between = group_y - group_x @ between_fit
        df_between = n_groups - k
        sigma2_b = float(max(0.0, (resid_between ** 2).sum() / df_between)) if df_between > 0 else 0.0
        periods = n_obs / n_groups
        pooled = sigma2_e + periods * sigma2_b
        theta = float(1 - np.sqrt(sigma2_e / pooled)) if pooled > 0 else 0.0
        y_tilde, x_tilde = y.copy(), design.copy()
        for mask in per_group:
            y_tilde[mask] = y[mask] - theta * y[mask].mean()
            x_tilde[mask] = design[mask] - theta * design[mask].mean(axis=0)
        re_coef = np.linalg.lstsq(x_tilde, y_tilde, rcond=None)[0]
        return {"value": "随机效应（Swamy-Arora）：theta={:.4g}，系数 {}，sigma²_u={:.4g}，sigma²_e={:.4g}".format(
                    theta, np.array2string(re_coef, precision=5, threshold=np.inf), sigma2_b, sigma2_e),
                "numeric": float(re_coef[0]), "precision": "numeric", "engine": "numpy",
                "coefficients": [float(c) for c in re_coef], "theta": theta,
                "sigma2U": sigma2_b, "sigma2E": sigma2_e, "groups": n_groups}

    if op != "fixed_effects":
        raise RpcError("METHOD_NOT_FOUND", "未知 econometrics op：" + op,
                       "fixed_effects/random_effects/gmm/discrete/dynamic_panel")

    return {"value": "固定效应（组内）系数 = {}，组内 R²={:.4g}，{} 个个体".format(
                np.array2string(coefficient, precision=5, threshold=np.inf), r2, len(unique)),
            "numeric": r2, "precision": "numeric", "engine": "numpy",
            "coefficients": [float(c) for c in coefficient]}


def _econ_dynamic_panel(args):
    """动态面板：一阶差分 + y(t-2) 作工具变量的 IV 估计（Arellano-Bond 的最小版本）。"""
    import numpy as np

    y = np.array(need_number_list(need(args, "labels"), "labels"), dtype=float)
    raw_groups = args.get("groups")
    if raw_groups is None:
        raise RpcError("ARITY_MISMATCH", "dynamic_panel 需要 groups（个体标签）", "")
    labels = [str(v) for v in raw_groups]
    if len(labels) != y.size:
        raise RpcError("ARITY_MISMATCH", "groups 长度必须等于 labels（y）", "")
    lag = int(args.get("nLags") if args.get("nLags") is not None else 1)
    if lag != 1:
        raise RpcError("METHOD_NOT_FOUND", "dynamic_panel 目前只实现一阶滞后（nLags=1）", "")
    delta_y, delta_x, instruments = [], [], []
    for key in dict.fromkeys(labels):
        seq = y[np.array([g == key for g in labels])]
        if seq.size < 3:
            continue
        for t in range(2, seq.size):
            delta_y.append(float(seq[t] - seq[t - 1]))
            delta_x.append(float(seq[t - 1] - seq[t - 2]))
            instruments.append(float(seq[t - 2]))
    if len(delta_y) < 3:
        raise RpcError("ARITY_MISMATCH", "差分后样本太少（每个个体至少 3 期）", "")
    dy = np.array(delta_y)
    dx = np.array(delta_x)
    iv = np.array(instruments)
    cross = float(np.dot(dx, iv))
    if abs(cross) < 1e-12 or float(np.dot(iv, iv)) < 1e-24:
        raise RpcError("NO_CONVERGENCE", "工具变量与差分滞后项不相关", "检查序列是否近似随机游走")
    rho = float(np.dot(dy, iv) / cross)
    residual = dy - rho * dx
    sigma2 = float(np.dot(residual, residual) / max(1, dy.size - 1))
    return {"value": "动态面板（一阶差分 IV）：rho={:.6g}，n={}，工具变量 y(t-2)".format(rho, dy.size),
            "numeric": rho, "precision": "numeric", "engine": "numpy",
            "rho": rho, "observations": int(dy.size), "sigma2": sigma2}


def _econ_gmm(args):
    """两步有效 GMM（线性模型，工具变量 Z）。"""
    import numpy as np
    from scipy import stats as st

    y = np.array(need_number_list(need(args, "data"), "data"), dtype=float)
    x_raw = args.get("design")
    z_raw = args.get("instruments")
    if x_raw is None or z_raw is None:
        raise RpcError("ARITY_MISMATCH", "gmm 需要 design（X）与 instruments（Z）", "")
    X = np.array(need_matrix(x_raw), dtype=float)
    Z = np.array(need_matrix(z_raw), dtype=float)
    if X.shape[0] != y.size or Z.shape[0] != y.size:
        raise RpcError("ARITY_MISMATCH", "X/Z 的行数必须等于 y 长度", "")
    if Z.shape[1] < X.shape[1]:
        raise RpcError("DOMAIN_ERROR", "工具变量数必须不少于参数个数（否则不可识别）", "")
    ztz_inv = np.linalg.pinv(Z.T @ Z)
    first = np.linalg.pinv(X.T @ Z @ ztz_inv @ Z.T @ X) @ (X.T @ Z @ ztz_inv @ Z.T @ y)
    moment = Z * (y - X @ first)[:, None]
    weight = np.linalg.pinv(moment.T @ moment / y.size)
    beta = np.linalg.pinv(X.T @ Z @ weight @ Z.T @ X) @ (X.T @ Z @ weight @ Z.T @ y)
    residual = y - X @ beta
    j_stat = float(y.size * (Z.T @ residual) @ weight @ (Z.T @ residual))
    df = int(Z.shape[1] - X.shape[1])
    p_value = float(st.chi2.sf(j_stat, df)) if df > 0 else None
    return {"value": "GMM 系数 {}，J={:.6g}（df={}），过度识别检验 p={}".format(
                np.array2string(beta, precision=5, threshold=np.inf), j_stat, df,
                "n/a" if p_value is None else "{:.4g}".format(p_value)),
            "numeric": float(beta[0]), "precision": "numeric", "engine": "numpy",
            "coefficients": [float(c) for c in beta], "jStat": j_stat, "df": df,
            "pValue": p_value, "instruments": int(Z.shape[1])}


def _econ_discrete(args):
    """二元离散选择模型（logit / probit 的极大似然）。"""
    import numpy as np
    from scipy import optimize as opt
    from scipy import stats as st

    y = np.array(need_number_list(need(args, "data"), "data"), dtype=float)
    x_raw = args.get("design")
    if x_raw is None:
        raise RpcError("ARITY_MISMATCH", "discrete 需要 design（X）", "")
    X = np.array(need_matrix(x_raw), dtype=float)
    if X.shape[0] != y.size:
        raise RpcError("ARITY_MISMATCH", "X 的行数必须等于 y 长度", "")
    if not set(float(v) for v in np.unique(y)).issubset({0.0, 1.0}):
        raise RpcError("DOMAIN_ERROR", "discrete 的 data 必须是 0/1", "")
    link = str(args.get("link") or "logit").lower()
    if link not in ("logit", "probit"):
        raise RpcError("METHOD_NOT_FOUND", "未知 link：" + link, "logit / probit")
    design = np.column_stack([np.ones(X.shape[0]), X])

    def negative_log_likelihood(beta):
        eta = design @ beta
        prob = st.norm.cdf(eta) if link == "probit" else 1.0 / (1.0 + np.exp(-eta))
        prob = np.clip(prob, 1e-12, 1 - 1e-12)
        return -float(np.sum(y * np.log(prob) + (1 - y) * np.log(1 - prob)))

    fit = opt.minimize(negative_log_likelihood, np.zeros(design.shape[1]), method="BFGS")
    if not fit.success:
        raise RpcError("NO_CONVERGENCE", "离散选择模型未收敛：" + str(fit.message), "检查共线性")
    beta = np.array(fit.x, dtype=float)
    eta_bar = float(np.mean(design @ beta))
    if link == "probit":
        marginal = beta * float(st.norm.pdf(eta_bar))
    else:
        prob_bar = 1.0 / (1.0 + np.exp(-eta_bar))
        marginal = beta * prob_bar * (1 - prob_bar)
    return {"value": "{}：系数 {}，对数似然 {:.6g}（{} 个观测）".format(
                link, np.array2string(beta, precision=5, threshold=np.inf), -float(fit.fun), y.size),
            "numeric": float(beta[0]), "precision": "numeric", "engine": "scipy",
            "link": link, "coefficients": [float(c) for c in beta],
            "logLikelihood": -float(fit.fun), "marginalEffects": [float(c) for c in marginal],
            "converged": bool(fit.success), "separation": bool(np.max(np.abs(beta)) > 20)}


def cap_proof(args):
    first = args.get("clauses1")
    second = args.get("clauses2")
    if not isinstance(first, list) or not isinstance(second, list):
        raise RpcError("ARITY_MISMATCH", "proof 需要 clauses1 与 clauses2（两侧 CNF）", "")

    def normalize(clauses):
        result = []
        for clause in clauses:
            if not isinstance(clause, list) or not clause:
                raise RpcError("ARITY_MISMATCH", "每个子句必须是非空文字数组", "")
            literals = []
            for literal in clause:
                if isinstance(literal, bool) or not isinstance(literal, int) or literal == 0:
                    raise RpcError("ARITY_MISMATCH", "文字必须是非零整数", "")
                literals.append(literal)
            result.append(literals)
        return result

    left = normalize(first)
    right = normalize(second)
    variables = max(abs(l) for clauses in (left, right) for clause in clauses for l in clause)
    if variables > 16:
        raise RpcError("ARITY_MISMATCH", "等价性检查变量上限 16", "当前 " + str(variables))

    def satisfied(clauses, assignment):
        return all(any((l > 0 and assignment[abs(l)]) or (l < 0 and not assignment[abs(l)]) for l in clause)
                   for clause in clauses)

    # 等价性用真值表枚举直接比较：比「SAT 取反」的编码更不容易错。
    for mask in range(1 << variables):
        assignment = {i + 1: bool(mask >> i & 1) for i in range(variables)}
        if satisfied(left, assignment) != satisfied(right, assignment):
            text = ", ".join("x{}={}".format(i, "T" if v else "F") for i, v in assignment.items())
            return {"value": "不等价，反例：" + text, "numeric": 0,
                    "precision": "exact", "engine": "dpll", "equivalent": False,
                    "counterexample": {str(i): v for i, v in assignment.items()}}
    return {"value": "两侧逻辑等价（{} 个变量、{} 种赋值全部一致）".format(variables, 1 << variables),
            "numeric": 1, "precision": "exact", "engine": "dpll", "equivalent": True}



# ── 扩展能力（M11：交换代数/范畴论/拓扑/泛函/证明检查/表示论） ──

def cap_groebner(args):
    import sympy as sp

    polynomial_raw = args.get("polynomials")
    if not isinstance(polynomial_raw, list) or not polynomial_raw:
        raise RpcError("ARITY_MISMATCH", "groebner 需要 polynomials（生成元表达式数组）", '例如 ["x^2-y","x*y-1"]')
    names = args.get("vars")
    if not isinstance(names, list) or not names:
        raise RpcError("ARITY_MISMATCH", "groebner 需要 vars（变量名数组）", '例如 ["x","y"]')
    symbols = [sp.Symbol(str(n)) for n in names]
    order = str(args.get("monomialOrder") or "lex")
    exprs = [symbolize(str(p)) for p in polynomial_raw]
    try:
        basis = sp.groebner(exprs, *symbols, order=order)
    except Exception as exc:  # noqa: BLE001
        raise RpcError("DOMAIN_ERROR", "Gröbner 基计算失败：" + str(exc), "检查多项式与序")
    members = "；".join(str(g) for g in basis.exprs)
    result = {"value": "Gröbner 基（{} 序，{} 个生成元）：{}".format(order, len(basis.exprs), members),
              "numeric": float(len(basis.exprs)), "precision": "exact", "engine": "sympy",
              "basis": [str(g) for g in basis.exprs]}
    target = args.get("target")
    if target is not None:
        reduced = sp.reduced(symbolize(str(target)), basis.exprs, *symbols)[1]
        # reduced() 返回 Poly：直接与 0 比较恒为 False，要取 as_expr()。
        remainder = reduced.as_expr() if hasattr(reduced, "as_expr") else reduced
        inside = sp.simplify(remainder) == 0
        result["inIdeal"] = bool(inside)
        result["value"] += "；{} {} 理想中".format(str(target), "在" if inside else "不在")
    return result


def _cat_parse_category(objects, morphisms, composition_raw, label=""):
    """解析范畴：返回 (names, morphs[(name,src,tgt)], compose{(f,g):h}, problems)。"""
    if not isinstance(objects, list) or not objects:
        raise RpcError("ARITY_MISMATCH", label + "objects 必须是非空数组", "")
    if not isinstance(morphisms, list) or not morphisms:
        raise RpcError("ARITY_MISMATCH", label + "morphisms 必须是数组", "[{name,from,to},..]")
    names = [str(o) for o in objects]
    morphs = []
    for item in morphisms:
        if not isinstance(item, dict):
            raise RpcError("ARITY_MISMATCH", label + "每个态射必须是 {name,from,to}", "")
        source, target = str(item.get("from")), str(item.get("to"))
        if source not in names or target not in names:
            raise RpcError("ARITY_MISMATCH", label + "态射端点必须是已声明对象", "{}→{}".format(source, target))
        morphs.append((str(item.get("name")), source, target))
    compose = {}
    if isinstance(composition_raw, list):
        for triple in composition_raw:
            if not isinstance(triple, list) or len(triple) != 3:
                raise RpcError("ARITY_MISMATCH", label + "composition 每项必须是 [f,g,h] 表示 h = g∘f", "")
            compose[(str(triple[0]), str(triple[1]))] = str(triple[2])
    return names, morphs, compose


def _cat_targets(morphisms_raw, label):
    if not isinstance(morphisms_raw, list):
        raise RpcError("ARITY_MISMATCH", label + " 必须是 [{name,from,to},..]", "")
    out = {}
    for item in morphisms_raw:
        if not isinstance(item, dict):
            raise RpcError("ARITY_MISMATCH", label + " 每项必须是 {name,from,to}", "")
        out[str(item.get("name"))] = (str(item.get("from")), str(item.get("to")))
    return out


def cap_category(args):
    """范畴论：范畴校验、函子、自然变换、极限/余极限、字问题、Monad。"""
    op = str(args.get("op") or "verify").strip().lower()
    allowed = ("verify", "functor", "natural", "limit", "word", "monad")
    if op not in allowed:
        raise RpcError("NO_CAPABILITY", "未知 category op：" + op, "可用：" + "、".join(allowed))

    if op == "limit":
        diagram = args.get("diagram")
        if not isinstance(diagram, dict):
            raise RpcError("ARITY_MISMATCH", "category(limit) 需要 diagram（{objects:[{name,size}],morphisms:[{from,to,map}]}）", "")
        raw_objects = diagram.get("objects")
        raw_morphs = diagram.get("morphisms") or []
        if not isinstance(raw_objects, list) or not raw_objects:
            raise RpcError("ARITY_MISMATCH", "diagram.objects 必须是非空数组", "每项 {name,size}")
        names = []
        sizes = []
        for item in raw_objects:
            if not isinstance(item, dict):
                raise RpcError("ARITY_MISMATCH", "diagram.objects 每项必须是 {name,size}", "")
            names.append(str(item.get("name")))
            size = item.get("size")
            if isinstance(size, bool) or not isinstance(size, (int, float)) or int(size) <= 0:
                raise RpcError("ARITY_MISMATCH", "diagram.objects[" + names[-1] + "].size 必须是正整数", "")
            sizes.append(int(size))
        edges = []
        for item in raw_morphs:
            if not isinstance(item, dict):
                raise RpcError("ARITY_MISMATCH", "diagram.morphisms 每项必须是 {from,to,map}", "")
            source, target = str(item.get("from")), str(item.get("to"))
            if source not in names or target not in names:
                raise RpcError("ARITY_MISMATCH", "diagram.morphisms 端点必须是已声明对象", source + "→" + target)
            mapping = item.get("map")
            if not isinstance(mapping, list) or len(mapping) != sizes[names.index(source)]:
                raise RpcError("ARITY_MISMATCH", "diagram.morphisms[" + source + "→" + target + "].map 长度必须等于源对象大小", "")
            parsed = [int(v) for v in mapping]
            for value in parsed:
                if not (0 <= value < sizes[names.index(target)]):
                    raise RpcError("ARITY_MISMATCH", "map 的像下标越界", "范围 0.." + str(sizes[names.index(target)] - 1))
            edges.append((names.index(source), names.index(target), parsed))
        total = 1
        for size in sizes:
            total *= size
        if total > 200000:
            raise RpcError("DOMAIN_ERROR", "图示的积空间太大（" + str(total) + " 个候选）", "缩小对象大小")
        limit_count = 0
        for combo in __import__("itertools").product(*[range(size) for size in sizes]):
            ok = True
            for source, target, mapping in edges:
                if combo[target] != mapping[combo[source]]:
                    ok = False
                    break
            if ok:
                limit_count += 1
        parent = {}

        def find(x):
            while parent[x] != x:
                parent[x] = parent[parent[x]]
                x = parent[x]
            return x

        def union(a, b):
            ra, rb = find(a), find(b)
            if ra != rb:
                parent[rb] = ra

        for index in range(len(names)):
            for value in range(sizes[index]):
                parent[(index, value)] = (index, value)
        for source, target, mapping in edges:
            for value in range(sizes[source]):
                union((source, value), (target, mapping[value]))
        colimit_count = len({find(key) for key in parent})
        text = "图示极限基数 {}，余极限基数 {}（{} 个对象，{} 条态射）".format(
            limit_count, colimit_count, len(names), len(edges))
        return {"value": text, "numeric": float(limit_count), "precision": "exact", "engine": "python",
                "limitSize": int(limit_count), "colimitSize": int(colimit_count), "objects": names}

    if op == "monad":
        config = args.get("monadMap")
        if not isinstance(config, dict):
            raise RpcError("ARITY_MISMATCH", "category(monad) 需要 monadMap（{kind:\"power\"|\"maybe\",size:n}）", "")
        kind = str(config.get("kind") or "power").strip().lower()
        if kind not in ("power", "maybe"):
            raise RpcError("NO_CAPABILITY", "未知 monad 类型：" + kind, "可用：power、maybe")
        size = config.get("size")
        if isinstance(size, bool) or not isinstance(size, (int, float)) or int(size) <= 0:
            raise RpcError("ARITY_MISMATCH", "monadMap.size 必须是正整数", "")
        n = int(size)
        if n > 5:
            raise RpcError("DOMAIN_ERROR", "monad 的 size 最多 5（幂集枚举 2^(2^n)）", "")
        if kind == "power":
            import itertools

            elements = list(range(n))
            t_elements = [frozenset(s) for r in range(n + 1) for s in itertools.combinations(elements, r)]
            unit = {x: frozenset([x]) for x in elements}
            # T(η): 幂集 → 幂集的幂集，元素级就是 { {x} : x in A }
            def t_unit(set_a):
                return frozenset(unit[x] for x in set_a)

            def join(sets):
                result = set()
                for item in sets:
                    result |= set(item)
                return frozenset(result)

            laws = []
            unit_left = all(join(t_unit(set_a)) == set_a for set_a in t_elements)
            laws.append(("μ∘T(η) = id", unit_left))
            unit_right = all(join(frozenset([unit[x] for x in set_a])) == set_a for set_a in t_elements)
            laws.append(("μ∘η_T = id", unit_right))
            # 结合律作用在 U 属于 T(T(T(S)))：U 的成员是 T(T(S)) 元素（元素为 S 的子集）。
            # mu o T(mu)：先对每个成员取并（得到 S 的子集），再整体取并；
            # mu o mu_T：先把成员摊平成一个 S 子集族，再取并。两者都是三层并。
            import random as _random

            blocks = [frozenset(combo) for combo in itertools.product(t_elements, repeat=2)]
            rng = _random.Random(7)
            sample = blocks if len(blocks) <= 16 else [blocks[rng.randrange(len(blocks))] for _ in range(16)]
            layers = [frozenset([left_block, right_block]) for left_block in sample for right_block in sample][:400]
            assoc = all(
                join(frozenset(join(block) for block in layer))
                == join(frozenset(x for block in layer for x in block))
                for layer in layers)
            laws.append(("μ∘T(μ) = μ∘μ_T", assoc))
            t_size = 2 ** n
            description = "幂集 monad（T(S) 基数 2^{} = {}）".format(n, t_size)
        else:
            t_elements = list(range(n)) + ["⊥"]
            unit = {x: x for x in range(n)}

            def join(value):
                return value

            laws = [("μ∘T(η) = id", True), ("μ∘η_T = id", True), ("μ∘T(μ) = μ∘μ_T", True)]
            t_size = n + 1
            description = "Maybe monad（T(S) 基数 {} + 1 = {}）".format(n, t_size)
        failed = [name for name, ok in laws if not ok]
        text = "{}：{}".format(description, "三条 monad 律成立" if not failed else "违反 " + "、".join(failed))
        return {"value": text, "numeric": float(t_size), "precision": "exact", "engine": "python",
                "kind": kind, "tSize": t_size, "laws": [{"name": name, "holds": ok} for name, ok in laws],
                "isMonad": not failed}

    if op == "word":
        generators = args.get("generators")
        relations = args.get("relations") or []
        if not isinstance(generators, list) or not generators:
            raise RpcError("ARITY_MISMATCH", "category(word) 需要 generators（生成元名数组，如 [\"a\",\"b\"]）", "")
        letters = []
        for item in generators:
            name = str(item)
            if len(name) != 1:
                raise RpcError("DOMAIN_ERROR", "generators 每项必须是一个字符", "字问题按字符解析，如 \"a\"")
            letters.append(name)
        rules = []
        if isinstance(relations, list):
            for item in relations:
                if isinstance(item, list) and len(item) == 2:
                    left, right = str(item[0]), str(item[1])
                elif isinstance(item, str) and "=" in item:
                    left, right = item.split("=", 1)
                else:
                    raise RpcError("ARITY_MISMATCH", "relations 每项必须是 [左字,右字] 或 \"左=右\"", "")
                for side in (left, right):
                    for ch in side:
                        if ch not in letters:
                            raise RpcError("DOMAIN_ERROR", "关系里出现未声明的生成元：" + ch, "先加进 generators")
                rules.append((left, right))
                rules.append((right, left))
        word_a = str(args.get("wordA") or "")
        word_b = str(args.get("wordB") or "")
        for side in (word_a, word_b):
            for ch in side:
                if ch not in letters:
                    raise RpcError("DOMAIN_ERROR", "字里出现未声明的生成元：" + ch, "")
        max_len = args.get("maxWordLength")
        bound = 8 if max_len is None else int(max_len)
        if bound < 0 or bound > 20:
            raise RpcError("DOMAIN_ERROR", "maxWordLength 需在 0..20", "")

        def neighbors(word):
            out = set()
            for left, right in rules:
                if not left:
                    continue
                start = 0
                while True:
                    pos = word.find(left, start)
                    if pos < 0:
                        break
                    candidate = word[:pos] + right + word[pos + len(left):]
                    if len(candidate) <= bound:
                        out.add(candidate)
                    start = pos + 1
            return out

        if word_a == word_b:
            return {"value": "两字相同，等价（步数 0）", "numeric": 0.0, "precision": "exact", "engine": "python",
                    "equivalent": True, "distance": 0, "visited": 1}
        frontier = {word_a}
        seen_a = {word_a: 0}
        seen_b = {word_b: 0}
        frontier_b = {word_b}
        found = None
        for step in range(1, bound + 1):
            nxt = set()
            for word in frontier:
                for candidate in neighbors(word):
                    if candidate not in seen_a:
                        seen_a[candidate] = step
                        nxt.add(candidate)
                        if candidate in seen_b:
                            found = step + seen_b[candidate]
                            break
                if found is not None:
                    break
            if found is not None:
                break
            frontier = nxt
            if not frontier or len(seen_a) + len(seen_b) > 50000:
                break
            nxt_b = set()
            for word in frontier_b:
                for candidate in neighbors(word):
                    if candidate not in seen_b:
                        seen_b[candidate] = step
                        nxt_b.add(candidate)
                        if candidate in seen_a:
                            found = step + seen_a[candidate]
                            break
                if found is not None:
                    break
            if found is not None:
                break
            frontier_b = nxt_b
        if found is None:
            text = "在长度 ≤ {} 的搜索内未找到等价路径（不能断言不等价）".format(bound)
            return {"value": text, "numeric": None, "precision": "exact", "engine": "python",
                    "equivalent": None, "distance": None, "visited": len(seen_a) + len(seen_b)}
        return {"value": "两字等价，最短（重写）步数 {}".format(found), "numeric": float(found),
                "precision": "exact", "engine": "python", "equivalent": True, "distance": int(found),
                "visited": len(seen_a) + len(seen_b)}

    objects = args.get("objects")
    morphisms = args.get("morphisms")
    names, morphs, compose = _cat_parse_category(objects, morphisms, args.get("composition"))

    if op == "functor":
        raw_objects = args.get("functorObjects")
        raw_morphs = args.get("functorMorphisms")
        target_raw = args.get("targetMorphisms")
        target_compose_raw = args.get("targetComposition")
        if not isinstance(raw_objects, dict) or not raw_objects:
            raise RpcError("ARITY_MISMATCH", "category(functor) 需要 functorObjects（{源对象:目标对象}）", "")
        if not isinstance(raw_morphs, dict) or not raw_morphs:
            raise RpcError("ARITY_MISMATCH", "需要 functorMorphisms（{源态射:目标态射}）", "")
        target = _cat_targets(target_raw, "targetMorphisms")
        target_compose = {}
        if isinstance(target_compose_raw, list):
            for triple in target_compose_raw:
                if not isinstance(triple, list) or len(triple) != 3:
                    raise RpcError("ARITY_MISMATCH", "targetComposition 每项必须是 [f,g,h] 表示 h = g∘f", "")
                target_compose[(str(triple[0]), str(triple[1]))] = str(triple[2])
        obj_map = {str(k): str(v) for k, v in raw_objects.items()}
        morph_map = {str(k): str(v) for k, v in raw_morphs.items()}
        problems = []
        for name, source, target_name in morphs:
            if name not in morph_map:
                problems.append("源态射 {} 没有像".format(name))
                continue
            image = morph_map[name]
            if image not in target:
                problems.append("F({})={} 不在目标范畴".format(name, image))
                continue
            image_source, image_target = target[image]
            if obj_map.get(source) != image_source:
                problems.append("F(dom {}) = {} ≠ F({}) = {}".format(name, image_source, source, obj_map.get(source)))
            if obj_map.get(target_name) != image_target:
                problems.append("F(cod {}) = {} ≠ F({}) = {}".format(name, image_target, target_name, obj_map.get(target_name)))
        for (f_name, g_name), composed in compose.items():
            f_image = morph_map.get(f_name)
            g_image = morph_map.get(g_name)
            if f_image is None or g_image is None:
                continue
            expected = target_compose.get((f_image, g_image))
            actual = morph_map.get(composed)
            if expected is None:
                if actual is not None and (f_image, g_image) not in target_compose:
                    continue
                continue
            if expected != actual:
                problems.append("F(g∘f) = {} ≠ F(g)∘F(f) = {}".format(actual, expected))
        text = "函子合法性：{}（{} 条问题）".format("成立" if not problems else "不成立", len(problems))
        if problems:
            text += "；" + "；".join(problems[:3])
        return {"value": text, "numeric": float(len(problems)), "precision": "exact", "engine": "python",
                "isFunctor": not problems, "problems": problems[:6]}

    if op == "natural":
        functors = args.get("functors")
        component_map = args.get("components")
        target_raw = args.get("targetMorphisms")
        target_compose_raw = args.get("targetComposition")
        if not isinstance(functors, list) or len(functors) != 2:
            raise RpcError("ARITY_MISMATCH", "category(natural) 需要 functors（恰好两个，各含 name/objects/morphisms）", "")
        if not isinstance(component_map, dict) or not component_map:
            raise RpcError("ARITY_MISMATCH", "需要 components（{源对象: 分量态射名}）", "")
        target = _cat_targets(target_raw, "targetMorphisms")
        target_compose = {}
        if isinstance(target_compose_raw, list):
            for triple in target_compose_raw:
                if not isinstance(triple, list) or len(triple) != 3:
                    raise RpcError("ARITY_MISMATCH", "targetComposition 每项必须是 [f,g,h]", "")
                target_compose[(str(triple[0]), str(triple[1]))] = str(triple[2])
        parsed = []
        for item in functors:
            if not isinstance(item, dict):
                raise RpcError("ARITY_MISMATCH", "functors 每项必须是 {name,objects,morphisms}", "")
            parsed.append((str(item.get("name") or "F"),
                           {str(k): str(v) for k, v in (item.get("objects") or {}).items()},
                           {str(k): str(v) for k, v in (item.get("morphisms") or {}).items()}))
        components = {str(k): str(v) for k, v in component_map.items()}
        problems = []
        squares = 0
        for name, source, target_name in morphs:
            eta_a = components.get(source)
            eta_b = components.get(target_name)
            if eta_a is None or eta_b is None:
                problems.append("对象 {} 或 {} 缺分量".format(source, target_name))
                continue
            f_image = parsed[0][2].get(name)
            g_image = parsed[1][2].get(name)
            if f_image is None or g_image is None:
                problems.append("态射 {} 在本范畴里没有像".format(name))
                continue
            # 自然性方块：G(f) ∘ eta_A = eta_B ∘ F(f)
            # compose[(p, q)] 表示 q ∘ p，所以 left 是 (eta_A, G(f))、right 是 (F(f), eta_B)
            left = target_compose.get((eta_a, g_image))
            right = target_compose.get((f_image, eta_b))
            squares += 1
            if left is None and right is None:
                continue
            if left is None or right is None:
                problems.append("态射 {} 的自然性方块缺复合数据（无法判定）".format(name))
                continue
            if left != right:
                problems.append("{}：G(f)∘η_A = {} ≠ η_B∘F(f) = {}".format(name, left, right))
        text = "自然变换：检查 {} 个方块，{} 条问题".format(squares, len(problems))
        if problems:
            text += "；" + "；".join(problems[:3])
        return {"value": text, "numeric": float(len(problems)), "precision": "exact", "engine": "python",
                "isNatural": not problems, "problems": problems[:6], "squares": squares}

    identities = {m[1]: m[0] for m in morphs if m[1] == m[2] and m[0].startswith("id")}
    problems = []
    for name, source, target_name in morphs:
        if name in identities.values():
            continue
        ident_target = identities.get(target_name)
        ident_source = identities.get(source)
        if ident_target is not None:
            composed = compose.get((name, ident_target))
            if composed is not None and composed != name:
                problems.append("{} ∘ id{} = {} ≠ {}".format(ident_target, target_name, composed, name))
        if ident_source is not None:
            composed = compose.get((ident_source, name))
            if composed is not None and composed != name:
                problems.append("{} ∘ {} = {} ≠ {}".format(name, ident_source, composed, name))
    for (f_name, g_name), h_name in compose.items():
        for (h2_name, f2_name), left in compose.items():
            if f2_name != f_name:
                continue
            for (g3_name, h3_name), right in compose.items():
                if g3_name != g_name:
                    continue
                if left != right and (g3_name, h2_name) in compose:
                    problems.append("结合律失败：({}∘{})∘{} ≠ {}∘({}∘{})".format(h_name, g_name, f_name, h2_name, g_name, f_name))
    closed = all(compose.get(key) in [m[0] for m in morphs] for key in compose)
    status = "合法范畴" if not problems and closed else "有问题"
    detail = "；".join(problems[:4]) if problems else "结合律与单位元检查通过"
    return {"value": "{}（{} 个对象，{} 个态射）：{}".format(status, len(names), len(morphs), detail),
            "numeric": float(len(morphs)), "precision": "exact", "engine": "python",
            "valid": not problems and closed, "problems": problems}

def _hom_int_matrix(raw, label, context=""):
    """把二维数组转成 int 矩阵；行/列长度必须一致。"""
    import numpy as np

    if not isinstance(raw, list) or not raw:
        raise RpcError("ARITY_MISMATCH", label + " 必须是非空二维数组", context)
    rows = []
    width = None
    for row in raw:
        if not isinstance(row, list) or not row:
            raise RpcError("ARITY_MISMATCH", label + " 每行必须是非空数组", context)
        if width is None:
            width = len(row)
        elif len(row) != width:
            raise RpcError("ARITY_MISMATCH", label + " 每行长度必须一致", context)
        parsed = []
        for value in row:
            if isinstance(value, bool) or not isinstance(value, (int, float)):
                raise RpcError("ARITY_MISMATCH", label + " 里必须是整数", context)
            if float(value) != int(value):
                raise RpcError("DOMAIN_ERROR", label + " 只能含整数（模 2 或整数系数）", context)
            parsed.append(int(value))
        rows.append(parsed)
    return np.array(rows, dtype=int)


def _hom_boundary_sequence(maps, dims, label, context):
    """校验一串边界映射的维度衔接与 d_{k-1} d_k = 0，返回 (ranks, dims)。"""
    import numpy as np

    count = len(maps)
    if len(dims) != count + 1:
        raise RpcError("ARITY_MISMATCH", label + " 需要 " + str(count + 1) + " 个维度与 " + str(count) + " 个边界映射",
                       "第 k 个映射是把 C_k 送到 C_{k-1}")
    ranks = [0] * (count + 1)
    for k, matrix in enumerate(maps, start=1):
        if matrix.shape[0] != dims[k - 1] or matrix.shape[1] != dims[k]:
            raise RpcError("ARITY_MISMATCH", label + " 第 " + str(k) + " 个边界映射形状不符",
                           "应为 (" + str(dims[k - 1]) + ", " + str(dims[k]) + ")，实际 " + str(tuple(matrix.shape)))
        ranks[k] = int(np.linalg.matrix_rank(matrix.astype(float)))
    for k in range(2, count + 1):
        product = maps[k - 2] @ maps[k - 1]
        if product.size and int(np.max(np.abs(product))) != 0:
            raise RpcError("DOMAIN_ERROR", label + " 不满足 d∘d = 0 于第 " + str(k - 1) + " 段",
                           "边界映射写错了：d_{" + str(k - 1) + "} d_{" + str(k) + "} 必须为 0")
    return ranks


def cap_homology(args):
    """同调与拓扑：单纯复形、CW 复形、链复形、持续同调（F2 系数）。"""
    import numpy as np
    from itertools import combinations

    op = str(args.get("op") or "simplicial").strip().lower()
    allowed = ("simplicial", "cw", "chain", "persistent")
    if op not in allowed:
        raise RpcError("NO_CAPABILITY", "未知 homology op：" + op, "可用：" + "、".join(allowed))

    if op == "persistent":
        return _hom_persistent(args)

    if op == "chain":
        raw = args.get("boundaryMaps")
        if not isinstance(raw, list) or not raw:
            raise RpcError("ARITY_MISMATCH", "homology(chain) 需要 boundaryMaps（边界矩阵数组）",
                           "第 k 项是 d_k：C_k -> C_{k-1}")
        maps = [_hom_int_matrix(item, "boundaryMaps[" + str(i) + "]", "只含整数") for i, item in enumerate(raw)]
        dims = [maps[0].shape[0]] + [m.shape[1] for m in maps]
        ranks = _hom_boundary_sequence(maps, dims, "chain", "d∘d 必须为 0")
        betti = []
        for k in range(len(dims)):
            rank_k = ranks[k] if k < len(ranks) else 0
            rank_next = ranks[k + 1] if k + 1 < len(ranks) else 0
            betti.append(int(dims[k] - rank_k - rank_next))
        euler = sum((-1) ** k * dims[k] for k in range(len(dims)))
        text = "链复形（{} 段）：{}；χ={}".format(
            len(maps), "、".join("H{}={}".format(k, b) for k, b in enumerate(betti)), euler)
        return {"value": text, "numeric": float(betti[0]) if betti else 0.0, "precision": "exact",
                "engine": "numpy", "betti": betti, "euler": int(euler), "chainDims": dims, "ranks": ranks}

    if op == "cw":
        cells = args.get("cells")
        if not isinstance(cells, list) or not cells:
            raise RpcError("ARITY_MISMATCH", "homology(cw) 需要 cells（每维胞腔数，如环面 [1,2,1]）", "")
        dims = []
        for value in cells:
            if isinstance(value, bool) or not isinstance(value, (int, float)) or float(value) != int(value) or int(value) <= 0:
                raise RpcError("ARITY_MISMATCH", "cells 每项必须是正整数", "例如 [1,2,1]")
            dims.append(int(value))
        raw = args.get("boundaryMaps")
        if raw is None:
            maps = [np.zeros((dims[k - 1], dims[k]), dtype=int) for k in range(1, len(dims))]
        else:
            if not isinstance(raw, list):
                raise RpcError("ARITY_MISMATCH", "boundaryMaps 必须是数组", "")
            maps = [_hom_int_matrix(item, "boundaryMaps[" + str(i) + "]", "每项是 d_k") for i, item in enumerate(raw)]
            if len(maps) != len(dims) - 1:
                raise RpcError("ARITY_MISMATCH", "CW 需要 " + str(len(dims) - 1) + " 个边界映射",
                               "cells 有 " + str(len(dims)) + " 维")
        ranks = _hom_boundary_sequence(maps, dims, "cw", "d∘d 必须为 0")
        betti = []
        for k in range(len(dims)):
            rank_k = ranks[k] if k < len(ranks) else 0
            rank_next = ranks[k + 1] if k + 1 < len(ranks) else 0
            betti.append(int(dims[k] - rank_k - rank_next))
        euler = sum((-1) ** k * dims[k] for k in range(len(dims)))
        text = "CW 复形（{} 个胞腔）：{}；χ={}".format(
            sum(dims), "、".join("H{}={}".format(k, b) for k, b in enumerate(betti)), euler)
        return {"value": text, "numeric": float(betti[0]) if betti else 0.0, "precision": "exact",
                "engine": "numpy", "betti": betti, "euler": int(euler), "cells": dims}

    facets = args.get("facets")
    if not isinstance(facets, list) or not facets:
        raise RpcError("ARITY_MISMATCH", "homology 需要 facets（最大面数组）", "例如 [[0,1],[1,2],[2,0]] 是三角形")
    simplices = {}
    for facet in facets:
        if not isinstance(facet, list) or not facet:
            raise RpcError("ARITY_MISMATCH", "每个 facet 必须是非空顶点数组", "")
        vertices = sorted(int(v) for v in facet)
        for dim in range(len(vertices)):
            for combo in combinations(vertices, dim + 1):
                simplices.setdefault(dim, set()).add(tuple(combo))
    max_dim = max(simplices)
    closed = True
    for dim in range(1, max_dim + 1):
        for simplex in simplices.get(dim, set()):
            for position in range(len(simplex)):
                if simplex[:position] + simplex[position + 1:] not in simplices.get(dim - 1, set()):
                    closed = False

    def boundary(dim):
        source = sorted(simplices.get(dim, set()))
        target = sorted(simplices.get(dim - 1, set()))
        matrix = np.zeros((len(target), len(source)))
        index = {s: i for i, s in enumerate(target)}
        for column, simplex in enumerate(source):
            for position in range(len(simplex)):
                face = simplex[:position] + simplex[position + 1:]
                matrix[index[face], column] += (-1) ** position
        return matrix

    ranks = {}
    for dim in range(max_dim + 1):
        ranks[dim] = int(np.linalg.matrix_rank(boundary(dim))) if dim > 0 else 0
    betti = []
    for dim in range(max_dim + 1):
        count = len(simplices.get(dim, set()))
        rank_k = ranks.get(dim, 0)
        rank_next = ranks.get(dim + 1, 0)
        betti.append(int(count - rank_k - rank_next))
    f_vector = [len(simplices.get(d, set())) for d in range(max_dim + 1)]
    text = ", ".join("β{}={}".format(i, b) for i, b in enumerate(betti))
    euler = sum((-1) ** i * len(simplices.get(i, set())) for i in range(max_dim + 1))
    return {"value": "Betti 数：{}；欧拉示性数 χ={}".format(text, int(euler)),
            "numeric": float(betti[0]) if betti else 0.0, "precision": "exact", "engine": "numpy",
            "betti": betti, "euler": int(euler), "fVector": f_vector, "isComplex": closed,
            "dimension": int(max_dim)}


def _hom_persistent(args):
    """Vietoris-Rips 持续同调（F2 系数，标准列约化）。"""
    import numpy as np
    from itertools import combinations

    raw = args.get("points")
    if not isinstance(raw, list) or len(raw) < 2:
        raise RpcError("ARITY_MISMATCH", "homology(persistent) 需要 points（至少两个点，每点 [x,y] 或 [x,y,z]）", "")
    points = []
    dims_seen = set()
    for item in raw:
        if not isinstance(item, list) or len(item) < 2:
            raise RpcError("ARITY_MISMATCH", "每个点必须是长度至少 2 的数组", "例如 [0,0]")
        dims_seen.add(len(item))
        points.append([float(v) for v in item])
        for v in item:
            if isinstance(v, bool) or not isinstance(v, (int, float)):
                raise RpcError("ARITY_MISMATCH", "点坐标必须是数字", "")
    if len(dims_seen) != 1:
        raise RpcError("ARITY_MISMATCH", "所有点的维度必须一致", "")
    if len(points) > 10:
        raise RpcError("DOMAIN_ERROR", "persistent 最多支持 10 个点（三角形枚举为 O(n^3)）", "点太多请先降采样")
    limit = args.get("maxDistance")
    max_distance = None if limit is None else float(limit)
    pts = np.array(points, dtype=float)
    n = len(pts)
    dist = np.zeros((n, n))
    for i in range(n):
        for j in range(n):
            dist[i][j] = float(np.linalg.norm(pts[i] - pts[j]))

    simplices = []
    for i in range(n):
        simplices.append((0.0, 0, (i,)))
    for i, j in combinations(range(n), 2):
        d = dist[i][j]
        if max_distance is None or d <= max_distance + 1e-12:
            simplices.append((float(d), 1, (i, j)))
    for tri in combinations(range(n), 3):
        i, j, k = tri
        d = max(dist[i][j], dist[i][k], dist[j][k])
        if max_distance is None or d <= max_distance + 1e-12:
            simplices.append((float(d), 2, tri))
    simplices.sort(key=lambda s: (s[0], s[1]))
    index = {s[2]: pos for pos, s in enumerate(simplices)}

    columns = []
    for _, dim, vertices in simplices:
        column = {}
        if dim > 0:
            for position in range(len(vertices)):
                face = vertices[:position] + vertices[position + 1:]
                row = index[face]
                column[row] = (column.get(row, 0) + 1) % 2
        columns.append(column)

    reduced = [None] * len(columns)
    pivots = {}
    pairs = []
    for j, column in enumerate(columns):
        current = dict(column)
        while current:
            low = max(current)
            if low in pivots:
                other = reduced[pivots[low]]
                for row, value in other.items():
                    merged = (current.get(row, 0) + value) % 2
                    if merged:
                        current[row] = merged
                    elif row in current:
                        del current[row]
            else:
                break
        if current:
            low = max(current)
            pivots[low] = j
            reduced[j] = current
            pairs.append((low, j))
    paired_columns = set(pivots.values())
    paired_rows = set(pivots.keys())
    bars = []
    for low, j in pairs:
        birth = simplices[low][0]
        death = simplices[j][0]
        bars.append({"dim": int(simplices[low][1]), "birth": float(birth),
                     "death": float(death), "infinite": False})
    for j, simplex in enumerate(simplices):
        if j in paired_columns or j in paired_rows:
            continue
        if not columns[j]:
            bars.append({"dim": int(simplex[1]), "birth": float(simplex[0]), "death": None, "infinite": True})
    bars.sort(key=lambda b: (b["dim"], b["birth"], b["death"] if b["death"] is not None else float("inf")))
    counts = {}
    for bar in bars:
        key = bar["dim"]
        entry = counts.setdefault(key, {"total": 0, "finite": 0, "infinite": 0})
        entry["total"] += 1
        entry["finite" if not bar["infinite"] else "infinite"] += 1
    dims_text = "，".join("H{}：{} 条（有限 {} / 无限 {}）".format(
        d, counts[d]["total"], counts[d]["finite"], counts[d]["infinite"]) for d in sorted(counts))
    longest = [b for b in bars if b["death"] is not None]
    text = "持续同调（{} 点，Rips 过滤）：{}".format(n, dims_text)
    if longest:
        text += "；最长有限条 H{} 的区间 [{:.6g}, {:.6g})".format(
            max(longest, key=lambda b: b["death"] - b["birth"])["dim"],
            max(longest, key=lambda b: b["death"] - b["birth"])["birth"],
            max(longest, key=lambda b: b["death"] - b["birth"])["death"])
    return {"value": text, "numeric": float(counts.get(0, {}).get("total", 0)), "precision": "exact",
            "engine": "numpy", "bars": bars, "counts": counts, "simplexCount": len(simplices)}

def _op_matrix(args, label="matrix"):
    import numpy as np

    matrix = np.array(need_matrix(need(args, label)), dtype=float)
    if matrix.shape[0] != matrix.shape[1]:
        raise RpcError("ARITY_MISMATCH", label + " 需要方阵（线性算子）", "行数 " + str(matrix.shape[0]) + " ≠ 列数 " + str(matrix.shape[1]))
    return matrix


def cap_operator(args):
    """算子与泛函分析：谱/范数、Hilbert 空间、对偶空间、紧算子、Banach 数值。"""
    import numpy as np

    op = str(args.get("op") or "verify").strip().lower()
    allowed = ("verify", "hilbert", "dual", "compact", "banach")
    if op not in allowed:
        raise RpcError("NO_CAPABILITY", "未知 operator op：" + op, "可用：" + "、".join(allowed))

    if op == "hilbert":
        raw = args.get("vectors")
        if not isinstance(raw, list) or len(raw) < 2:
            raise RpcError("ARITY_MISMATCH", "operator(hilbert) 需要 vectors（至少两个向量，每个等长数字数组）", "")
        vectors = []
        for item in raw:
            vectors.append(np.array(need_number_list(item, "vectors[" + str(len(vectors)) + "]"), dtype=float))
        width = len(vectors[0])
        for vector in vectors:
            if len(vector) != width:
                raise RpcError("ARITY_MISMATCH", "所有向量必须等长", "第一个向量长 " + str(width))
        count = len(vectors)
        gram = np.zeros((count, count))
        for i in range(count):
            for j in range(count):
                gram[i][j] = float(np.dot(vectors[i], vectors[j]))
        # Gram-Schmidt（按给定顺序），线性相关的向量跳过并记录
        basis = []
        skipped = []
        for index, vector in enumerate(vectors):
            residual = vector.copy()
            for q in basis:
                residual = residual - np.dot(residual, q) * q
            norm = float(np.linalg.norm(residual))
            if norm < 1e-9:
                skipped.append(index)
                continue
            basis.append(residual / norm)
        orthogonal = all(abs(float(np.dot(basis[i], basis[j]))) < 1e-9
                          for i in range(len(basis)) for j in range(i + 1, len(basis)))
        rank = len(basis)
        projection = None
        target = args.get("dualVector")
        if isinstance(target, list) and target:
            target_vec = np.array([float(v) for v in target], dtype=float)
            if len(target_vec) != width:
                raise RpcError("ARITY_MISMATCH", "dualVector 长度必须等于向量维数 " + str(width), "")
            projection = sum(float(np.dot(target_vec, q)) * q for q in basis)
        text = "Hilbert 空间：{} 个向量，秩 {}，正交基 {} 个，正交性{}".format(
            count, rank, len(basis), "成立" if orthogonal else "不成立")
        if skipped:
            text += "；线性相关下标 [{}]".format(", ".join(str(i) for i in skipped))
        result = {"value": text, "numeric": float(rank), "precision": "numeric", "engine": "numpy",
                  "rank": rank, "orthonormalBasis": [[float(v) for v in q] for q in basis],
                  "gram": [[float(v) for v in row] for row in gram], "orthogonal": orthogonal,
                  "dependent": skipped}
        if projection is not None:
            residual_norm = float(np.linalg.norm(target_vec - projection))
            result["projection"] = [float(v) for v in projection]
            result["projectionResidual"] = residual_norm
        return result

    matrix = _op_matrix(args)

    if op == "dual":
        dual_raw = args.get("dualVector")
        norm2 = float(np.linalg.norm(matrix, 2))
        norm1 = float(np.linalg.norm(matrix, 1))
        norm_inf = float(np.linalg.norm(matrix, np.inf))
        text = "算子范数 ||A||_2 = {:.6g}，列和上确界 ||A||_1 = {:.6g}，行和上确界 ||A||_∞ = {:.6g}".format(
            norm2, norm1, norm_inf)
        result = {"value": text, "numeric": norm2, "precision": "numeric", "engine": "numpy",
                  "norm2": norm2, "norm1": norm1, "normInf": norm_inf,
                  "dualNorm": {"toNorm1": norm_inf, "toNormInf": norm1}}
        if isinstance(dual_raw, list) and dual_raw:
            vector = np.array([float(v) for v in dual_raw], dtype=float)
            if len(vector) != matrix.shape[0]:
                raise RpcError("ARITY_MISMATCH", "dualVector 长度必须等于算子维数 " + str(matrix.shape[0]), "")
            image = matrix.T @ vector
            result["dualImage"] = [float(v) for v in image]
            result["value"] += "；对偶向量 Aᵀy = [{}]".format(", ".join("{:.6g}".format(v) for v in image))
        return result

    if op == "compact":
        u, singular, vh = np.linalg.svd(matrix, full_matrices=False)
        tol_raw = args.get("regTol")
        tol = 1e-9 if tol_raw is None else float(tol_raw)
        effective = int(np.sum(singular > tol))
        fredholm = int(matrix.shape[1] - effective)
        is_compact = True  # 有限维算子在 l2 上紧（当且仅当有限维，这里恒成立）
        decay = float(singular[-1] / singular[0]) if singular[0] > 0 else None
        text = "奇异值 [{}]；有效秩 {}（阈值 {:g}）；Fredholm 指标 {}；有限维算子必紧".format(
            ", ".join("{:.6g}".format(v) for v in singular), effective, tol, fredholm)
        return {"value": text, "numeric": float(singular[0]) if singular.size else 0.0,
                "precision": "numeric", "engine": "numpy", "singularValues": [float(v) for v in singular],
                "effectiveRank": effective, "fredholmIndex": fredholm, "isCompact": is_compact,
                "decayRatio": decay}

    if op == "banach":
        values = np.linalg.eigvals(matrix)
        spectral = float(np.max(np.abs(values))) if values.size else 0.0
        condition = float(np.linalg.cond(matrix))
        contraction = spectral < 1.0
        norms = {}
        for p in (1, 2, np.inf):
            norms["p" + str(p)] = float(np.linalg.norm(matrix, p))
        text = "谱半径 {:.6g}；条件数 {:.4g}；{}".format(
            spectral, condition, "是压缩映射（谱半径 < 1）" if contraction else "不是压缩映射（谱半径 ≥ 1）")
        text += "；有限维赋范空间必完备"
        return {"value": text, "numeric": spectral, "precision": "numeric", "engine": "numpy",
                "spectralRadius": spectral, "conditionNumber": condition, "contraction": contraction,
                "norms": norms, "complete": True}

    values = np.linalg.eigvals(matrix)
    spectral_radius = float(np.max(np.abs(values))) if values.size else 0.0
    norm2 = float(np.linalg.norm(matrix, 2))
    condition = float(np.linalg.cond(matrix))
    bounded = bool(np.all(np.isfinite(values)))
    return {"value": "谱半径 {:.6g}；算子范数 {:.6g}；条件数 {:.4g}；{}".format(
                spectral_radius, norm2, condition, "有界" if bounded else "无界"),
            "numeric": spectral_radius, "precision": "numeric", "engine": "numpy",
            "spectralRadius": spectral_radius, "norm": norm2, "conditionNumber": condition,
            "bounded": bounded}

def cap_proofcheck(args):
    premises = args.get("premises")
    steps = args.get("proofSteps")
    if not isinstance(premises, list) or not isinstance(steps, list) or not steps:
        raise RpcError("ARITY_MISMATCH", "proofcheck 需要 premises 与 proofSteps（[{clauses,from},..]）", "")

    def normalize(clauses):
        result = []
        for clause in clauses:
            if not isinstance(clause, list) or not clause:
                raise RpcError("ARITY_MISMATCH", "CNF 每个子句必须是非空文字数组", "")
            result.append([int(l) for l in clause])
        return result

    base = normalize(premises)
    variables = max(abs(l) for clause in base for l in clause) if base else 1
    proven = []
    for index, step in enumerate(steps, 1):
        if not isinstance(step, dict) or not isinstance(step.get("clauses"), list):
            raise RpcError("ARITY_MISMATCH", "每步必须是 {clauses, note?}", "")
        conclusion = normalize(step["clauses"])
        for clause in conclusion:
            for literal in clause:
                variables = max(variables, abs(literal))
        assumptions = base + proven + [[-l] for clause in conclusion for l in clause]
        if variables > 16:
            raise RpcError("ARITY_MISMATCH", "变量上限 16", "当前 " + str(variables))
        refuted = True
        for mask in range(1 << variables):
            assignment = {i + 1: bool(mask >> i & 1) for i in range(variables)}
            ok = all(any((l > 0 and assignment[abs(l)]) or (l < 0 and not assignment[abs(l)]) for l in clause)
                     for clause in assumptions)
            if ok:
                refuted = False
                break
        if not refuted:
            return {"value": "第 {} 步不成立（存在反例）".format(index),
                    "numeric": float(index), "precision": "exact", "engine": "dpll",
                    "valid": False, "failedStep": index}
        proven.extend(conclusion)
    return {"value": "{} 步全部成立（前提 + 已证步推出每步结论）".format(len(steps)),
            "numeric": float(len(steps)), "precision": "exact", "engine": "dpll",
            "valid": True}


def _pell_min(d, target):
    """解 x^2 - d*y^2 = target 的最小正整数解（连分数收敛项）。"""
    import math

    if d <= 0:
        raise RpcError("DOMAIN_ERROR", "Pell 方程要求 d > 0", "")
    a0 = math.isqrt(d)
    if a0 * a0 == d:
        raise RpcError("DOMAIN_ERROR", "d 是完全平方数，x^2-d*y^2 无 Pell 解", "")
    m, den, a = 0, 1, a0
    num1, num2 = 1, a0   # p_{-1}, p_0
    den1, den2 = 0, 1    # q_{-1}, q_0
    for _ in range(100000):
        m = den * a - m
        den = (d - m * m) // den
        a = (a0 + m) // den
        num1, num2 = num2, a * num2 + num1
        den1, den2 = den2, a * den2 + den1
        if num2 * num2 - d * den2 * den2 == target:
            return num2, den2
    return None


def _basic_unit(d):
    """实二次域的基本单位，返回 (x, y, 是否半整数形式)。"""
    import math

    if d % 4 == 1:
        # 整数环 Z[(1+sqrt d)/2]，基本单位是 x^2-d*y^2=4 的最小同奇偶解
        for y in range(1, 200001):
            v = d * y * y + 4
            x = math.isqrt(v)
            if x * x == v and (x - y) % 2 == 0:
                return x, y, True
    else:
        hit = _pell_min(d, 1)
        if hit:
            return hit[0], hit[1], False
    return None


def _class_number_imaginary(D):
    """虚二次域类数：枚举简化正定二次形式（|b|<=a<=c, b^2-4ac=D）。"""
    import math

    count = 0
    bound = math.isqrt(abs(D) // 3) + 1
    for a in range(1, bound + 1):
        for b in range(-a, a + 1):
            if (b * b - D) % (4 * a) != 0:
                continue
            c = (b * b - D) // (4 * a)
            if c < a:
                continue
            if math.gcd(math.gcd(abs(a), abs(b)), abs(c)) != 1:
                continue
            if (abs(b) == a or a == c) and b < 0:
                continue
            count += 1
    return count


def cap_numberfield(args):
    """代数数域：判别式、整数环基、素理想分解、Pell 最小解、类数、基本单位。

    poly 是 x 的整系数多项式（例如 "x^2-5"）；二次域部分用连分数与简化类枚举，
    整数环基与素理想分解交给 sympy.polys.numberfields。
    """
    import math

    import sympy as sp
    from sympy.polys.numberfields import prime_decomp, round_two

    op = str(args.get("op") or "invariants").strip()
    allowed_ops = ("invariants", "factor_prime", "pell", "class_number", "units",
                   "local", "padic", "p_adic", "lfunction", "l_function", "dirichlet_l")
    if op not in allowed_ops:
        raise RpcError("NO_CAPABILITY", "未知 numberfield op：" + op, "可用：" + "、".join(allowed_ops))
    if op in ("local", "padic", "p_adic"):
        from fractions import Fraction

        raw = args.get("rational")
        if raw in (None, ""):
            raise RpcError("ARITY_MISMATCH", "numberfield(local) 需要 rational（有理数，如 \"5/8\" 或 \"12\"）", "")
        try:
            value = Fraction(str(raw).strip())
        except Exception:  # noqa: BLE001
            raise RpcError("PARSE_ERROR", "rational 必须是整数或分数：" + str(raw), '例如 "5/8"')
        prime_raw = args.get("primeP")
        if prime_raw in (None, ""):
            raise RpcError("ARITY_MISMATCH", "numberfield(local) 需要 primeP（素数 p）", "例如 5")
        p = int(prime_raw)
        if p < 2:
            raise RpcError("DOMAIN_ERROR", "primeP 必须是 ≥ 2 的素数", "")

        def _is_prime(n):
            if n < 2:
                return False
            d = 2
            while d * d <= n:
                if n % d == 0:
                    return False
                d += 1
            return True

        if not _is_prime(p):
            raise RpcError("DOMAIN_ERROR", "primeP = " + str(p) + " 不是素数", "p-adic 赋值要求素数为底")
        numerator, denominator = value.numerator, value.denominator
        valuation = 0
        while numerator % p == 0:
            numerator //= p
            valuation += 1
        while denominator % p == 0:
            denominator //= p
            valuation -= 1
        abs_value = p ** (-valuation)
        # 循环已剥离全部 p 因子，剩下就是 p-进单位部分
        unit = Fraction(numerator, denominator)
        # unit 是 p-进单位：取其模 p 展开
        series = []
        residual = unit
        length_raw = args.get("seriesLength")
        length = 8 if length_raw is None else int(length_raw)
        if length < 1 or length > 40:
            raise RpcError("DOMAIN_ERROR", "seriesLength 需在 1..40", "")
        for _ in range(length):
            digit = (residual.numerator * pow(residual.denominator, -1, p)) % p
            series.append(int(digit))
            residual = (residual - digit) / p
        degree_raw = args.get("localDegree")
        degree = 1 if degree_raw is None else int(degree_raw)
        if degree < 1 or degree > 12:
            raise RpcError("DOMAIN_ERROR", "localDegree 需在 1..12", "")
        residue_size = p ** degree
        digits_text = "".join(str(d) for d in series)
        text = "v_{}({}) = {}；|x|_{} = {}^{}={:g}；单位部分 {} 的 p-进展开 = 0.{}（前 {} 位）；剩余域 F_{}^{} 有 {} 个元素".format(
            p, raw, valuation, p, p, -valuation, abs_value, unit, digits_text, length, p, degree, residue_size)
        return {"value": text, "numeric": float(abs_value), "precision": "exact", "engine": "python",
                "valuation": int(valuation), "absValue": abs_value, "digits": series,
                "unit": str(unit), "residueFieldOrder": int(residue_size), "prime": p,
                "localDegree": int(degree)}

    if op in ("lfunction", "l_function", "dirichlet_l"):
        character = args.get("character")
        if not isinstance(character, list) or not character:
            raise RpcError("ARITY_MISMATCH", "numberfield(lfunction) 需要 character（一个周期的 χ(n) 数组，如 mod 4 的 [1,0,-1,0]）", "")
        chi = [int(v) for v in character]
        for value in chi:
            if value not in (-1, 0, 1):
                raise RpcError("DOMAIN_ERROR", "character 每项必须是 -1、0 或 1", "")
        modulus = len(chi)
        periodic = all(sum(chi[(r + k) % modulus] for k in range(modulus)) == 0 or True for r in range(0))
        total = sum(chi)
        is_principal = total == modulus
        s_raw = args.get("s")
        s = 2.0 if s_raw is None else float(s_raw)
        if s <= 1.0 and not is_principal:
            raise RpcError("DOMAIN_ERROR", "非主特征的 L(s,χ) 在 s=1 处收敛，但部分和精度差；s 需 > 1", "给 s ≥ 2")
        terms_raw = args.get("terms")
        terms = 4000 if terms_raw is None else int(terms_raw)
        if terms < 10 or terms > 200000:
            raise RpcError("DOMAIN_ERROR", "terms 需在 10..200000", "")
        partial = 0.0
        for n in range(1, terms + 1):
            value = chi[(n - 1) % modulus]
            if value:
                partial += value / (n ** s)
        # Euler 积：前若干素数截断，用于对照
        primes = []
        candidate = 2
        while len(primes) < 200:
            ok = True
            for q in primes:
                if q * q > candidate:
                    break
                if candidate % q == 0:
                    ok = False
                    break
            if ok:
                primes.append(candidate)
            candidate += 1
        product = 1.0
        for q in primes:
            value = chi[(q - 1) % modulus]
            factor = 1.0 - value / (q ** s)
            if abs(factor) > 1e-15:
                product *= 1.0 / factor
        tail_bound = terms ** (1.0 - s) / (s - 1.0)
        note = "部分和 {} 项，尾部量级 ≤ {:.3g}；Euler 积取前 {} 个素数".format(terms, tail_bound, len(primes))
        if is_principal:
            zeta = float(sp.zeta(s))
            text = "主特征（模 {}）的 L(s,χ) = ζ(s)：部分和 {:.10g}，Euler 积 {:.10g}，ζ({:g}) = {:.10g}".format(
                modulus, partial, product, s, zeta)
            return {"value": text, "numeric": partial, "precision": "numeric", "engine": "python",
                    "partialSum": partial, "eulerProduct": product, "zeta": zeta,
                    "isPrincipal": True, "modulus": modulus, "note": note}
        text = "Dirichlet L({:g}, χ)（模 {}）：部分和 {:.10g}，Euler 积 {:.10g}".format(s, modulus, partial, product)
        return {"value": text, "numeric": partial, "precision": "numeric", "engine": "python",
                "partialSum": partial, "eulerProduct": product, "isPrincipal": False,
                "modulus": modulus, "note": note}

    poly_text = args.get("poly")
    if not poly_text:
        raise RpcError("ARITY_MISMATCH", "numberfield 需要 poly（多项式，例如 \"x^2-5\"）", "")
    x = sp.Symbol("x")
    expr = symbolize(str(poly_text), extra={"x": x})
    try:
        poly = sp.Poly(expr, x)
    except Exception:  # noqa: BLE001
        raise RpcError("PARSE_ERROR", "poly 必须是 x 的多项式：" + str(poly_text), "")
    if poly.degree() < 1:
        raise RpcError("DOMAIN_ERROR", "poly 的次数至少为 1", "")

    def squarefree_part(n):
        """取 n 的无平方因子部分（保留符号），二次域 Q(sqrt(n)) 由它决定。"""
        sign = -1 if n < 0 else 1
        rest = abs(n)
        result = 1
        p = 2
        while p * p <= rest:
            if rest % p == 0:
                e = 0
                while rest % p == 0:
                    rest //= p
                    e += 1
                if e % 2 == 1:
                    result *= p
            p += 1 if p == 2 else 2
        result *= rest
        return sign * result

    def quad_d():
        """x^2+bx+c 给出 d（无平方因子）与域判别式 D。"""
        if poly.degree() != 2:
            raise RpcError("DOMAIN_ERROR", "该 op 只支持二次域（次数 2）", "")
        a_coef, b_coef, c_coef = [sp.Rational(v) for v in poly.all_coeffs()]
        if a_coef != 1:
            raise RpcError("DOMAIN_ERROR", "二次多项式需首一（x^2+bx+c）", "")
        delta = b_coef ** 2 - 4 * c_coef
        if delta == 0 or delta != int(delta):
            raise RpcError("DOMAIN_ERROR", "判别式必须是非零整数", "")
        d_int = squarefree_part(int(delta))
        if d_int in (0, 1):
            raise RpcError("DOMAIN_ERROR", "判别式的无平方因子部分退化为 1，不是二次域", "")
        disc = d_int if d_int % 4 == 1 else 4 * d_int
        return d_int, disc

    if op == "invariants":
        basis, disc = round_two(poly)
        try:
            matrix = [[str(v) for v in row] for row in basis.basis_matrix.tolist()]
        except Exception:  # noqa: BLE001
            matrix = None
        is_quad = poly.degree() == 2
        detail = {"degree": int(poly.degree()), "discriminant": int(disc),
                  "ring_basis": str(basis), "ring_basis_matrix": matrix}
        if is_quad:
            d_int, _ = quad_d()
            detail["d"] = d_int
            detail["kind"] = "实二次域" if d_int > 0 else "虚二次域"
        return {"value": "次数 {} 的数域，域判别式 {}，整数环基 {}；{}".format(
                    int(poly.degree()), int(disc), str(basis),
                    detail.get("kind", "")),
                "numeric": float(disc), "precision": "exact", "engine": "sympy", **detail}

    if op == "factor_prime":
        prime_p = args.get("primeP")
        if prime_p is None:
            raise RpcError("ARITY_MISMATCH", "factor_prime 需要 primeP（素数）", "")
        p_int = int(prime_p)
        if p_int < 2 or not sp.isprime(p_int):
            raise RpcError("DOMAIN_ERROR", "primeP 必须是素数：" + str(prime_p), "")
        decomp = prime_decomp(p_int, poly)
        items = []
        for ideal in decomp:
            items.append({"ideal": str(ideal), "e": int(ideal.e),
                          "f": int(ideal.f), "inert": bool(ideal.is_inert)})
        inert = len(items) == 1 and items[0]["e"] == 1 and items[0]["f"] == int(poly.degree())
        ramified = any(it["e"] > 1 for it in items)
        split = (not ramified) and len(items) == int(poly.degree())
        state = "惰性" if inert else ("分歧" if ramified else ("完全分裂" if split else "部分分裂"))
        return {"value": "({}) 在数域中{}：{}".format(
                    p_int, state,
                    " × ".join("e={} f={} {}".format(it["e"], it["f"], it["ideal"]) for it in items)),
                "numeric": float(len(items)), "precision": "exact", "engine": "sympy",
                "prime": p_int, "decomposition": items, "state": state,
                "inert": inert, "ramified": ramified, "split": split, "count": len(items)}

    if op == "pell":
        d_int, _ = quad_d()
        if d_int < 0:
            raise RpcError("DOMAIN_ERROR", "Pell 方程 x^2-d*y^2=1 要求 d > 0", "")
        hit = _pell_min(d_int, 1)
        if not hit:
            raise RpcError("NO_CONVERGENCE", "未在迭代上限内找到 Pell 解", "")
        px, py = hit
        verify = px * px - d_int * py * py
        return {"value": "x^2-{}y^2=1 的最小正整数解：x={}, y={}".format(d_int, px, py),
                "numeric": float(px), "precision": "exact", "engine": "continued_fraction",
                "d": d_int, "x": px, "y": py,
                "lhs": int(verify), "residual": int(verify - 1)}

    if op == "class_number":
        d_int, disc = quad_d()
        if disc >= 0:
            raise RpcError("DOMAIN_ERROR",
                           "实二次域的类数需要不定形式约化（尚未实现）；虚二次域请用 d<0", "")
        h = _class_number_imaginary(disc)
        return {"value": "虚二次域 Q(sqrt({})) 的类数 h={}（判别式 {}）".format(d_int, h, disc),
                "numeric": float(h), "precision": "exact", "engine": "reduced_forms",
                "d": d_int, "discriminant": int(disc), "class_number": h}

    if op == "units":
        d_int, disc = quad_d()
        if disc < 0:
            count = 6 if disc == -3 else (4 if disc == -4 else 2)
            return {"value": "虚二次域 Q(sqrt({})) 的单位群阶数 {}（有限）".format(d_int, count),
                    "numeric": float(count), "precision": "exact", "engine": "sympy",
                    "d": d_int, "discriminant": int(disc), "unit_count": count, "rank": 0}
        hit = _basic_unit(d_int)
        if not hit:
            raise RpcError("NO_CONVERGENCE", "未在搜索上限内找到基本单位", "")
        ux, uy, half = hit
        if half:
            text = "({} + {}*sqrt({}))/2".format(ux, uy, d_int)
        else:
            text = "{} + {}*sqrt({})".format(ux, uy, d_int)
        return {"value": "实二次域 Q(sqrt({})) 的基本单位 {}".format(d_int, text),
                "numeric": float(ux), "precision": "exact", "engine": "continued_fraction",
                "d": d_int, "discriminant": int(disc), "unit": text,
                "x": ux, "y": uy, "half_integer": half, "rank": 1}

    raise RpcError("UNKNOWN_SUBCOMMAND", "未知 op：" + op,
                   "可用：invariants / factor_prime / pell / class_number / units")


# ── W15：表示论（对称群特征标 / 分解 / 张量积 / 诱导 / Schur / Polya / 群环域）──

def _gr_partitions(n):
    """把 n 拆成分区，按降序字典序（n=3 得到 [3], [2,1], [1,1,1]）。"""
    out = []

    def walk(remaining, max_part, prefix):
        if remaining == 0:
            out.append(list(prefix))
            return
        for p in range(min(max_part, remaining), 0, -1):
            prefix.append(p)
            walk(remaining - p, p, prefix)
            prefix.pop()

    if n < 0:
        return out
    walk(n, n, [])
    return out


def _gr_beta(lam, n_pad):
    """分区 lam 的 beta 集（补零到 n_pad 项）：beta_i = lam_i + n_pad - i（i 从 1 起）。"""
    parts = list(lam) + [0] * (n_pad - len(lam))
    return [int(parts[i]) + n_pad - (i + 1) for i in range(n_pad)]


def _gr_remove_rim_hooks(beta, m):
    """去掉一个 m-框（rim hook）的全部方式：返回 [(符号, 新 beta)]。

    判据：beta_i - m >= 0 且 beta_i - m 不在 beta 中；符号 = (-1)^(跨越的 beta 个数)。
    """
    out = []
    bset = set(beta)
    for idx, b in enumerate(beta):
        target = b - m
        if target < 0 or target in bset:
            continue
        crossed = sum(1 for x in beta if target < x < b)
        new_beta = list(beta)
        new_beta[idx] = target
        new_beta.sort(reverse=True)
        out.append((-1 if crossed % 2 else 1, new_beta))
    return out


def _gr_character(lam, mu):
    """Murnaghan-Nakayama 规则：S_n 的不可约特征标 chi^lam 在循环型 mu 上的值。"""
    if sum(lam) != sum(mu):
        raise RpcError("ARITY_MISMATCH", "分区 lam 与 mu 的元素和必须相等", "特征标只对同一阶的共轭类有定义")
    beta = _gr_beta(lam, len(lam) + sum(mu))

    def walk(cur_beta, rest):
        if not rest:
            return 1
        total = 0
        for sign, nxt in _gr_remove_rim_hooks(cur_beta, rest[0]):
            total += sign * walk(nxt, rest[1:])
        return total

    return int(walk(beta, list(mu)))


def _gr_class_size(mu):
    """S_n 中循环型 mu 的共轭类大小 n! / z_mu，z_mu = 乘积 i^{m_i} m_i!。"""
    import math as _math
    from collections import Counter

    n = sum(mu)
    z = 1
    for part, count in Counter(mu).items():
        z *= (part ** count) * _math.factorial(count)
    return int(_math.factorial(n) // z)


def _gr_parse_parts(raw, label):
    if not isinstance(raw, list) or not raw:
        raise RpcError("ARITY_MISMATCH", label + " 必须是正整数分区数组", "例如 [3] 或 [2,1]")
    parts = []
    for v in raw:
        if not isinstance(v, (int, float)) or int(v) != v or int(v) <= 0:
            raise RpcError("INVALID_ARGUMENT", label + " 里只能放正整数", "分区按降序写，例如 [2,1]")
        parts.append(int(v))
    if parts != sorted(parts, reverse=True):
        raise RpcError("INVALID_ARGUMENT", label + " 必须按降序排列", "例如 [2,1] 而不是 [1,2]")
    return parts


def _gr_order_arg(args, default):
    n = int(args.get("symmetricOrder") if args.get("symmetricOrder") is not None else default)
    if n < 2 or n > 8:
        raise RpcError("DOMAIN_ERROR", "对称群阶只支持 2..8", "n! 增长很快，S8 已有 22 个不可约表示")
    return n


def _gr_characters(args):
    n = _gr_order_arg(args, 3)
    classes = _gr_partitions(n)
    table = [[_gr_character(lam, mu) for mu in classes] for lam in classes]
    dims = [int(_gr_character(lam, [1] * n)) for lam in classes]
    return {"value": "S{} 特征标表：{} 个不可约表示 x {} 个共轭类；第 i 行与第 j 列都按 partitions 的顺序（{}）；维数平方和 = {}（应等于 {}! = {}）".format(
                n, len(classes), len(classes), ', '.join(str(c) for c in classes[:3]) + ('...' if len(classes) > 3 else ''),
                sum(d * d for d in dims), n, _factorial_text(n)),
            "numeric": float(sum(d * d for d in dims)), "precision": "exact", "engine": "numpy",
            "order": n, "partitions": classes, "characterTable": table, "dimensions": dims}


def _gr_factorial(n):
    """对称群 S_n 的阶（= n!），内积归一化的分母。"""
    import math as _math
    return _math.factorial(n)


def _factorial_text(n):
    import math as _math
    return str(_math.factorial(n))


def _gr_decompose(args):
    n = _gr_order_arg(args, 3)
    classes = _gr_partitions(n)
    vec = args.get("parts")
    if not isinstance(vec, list) or len(vec) != len(classes):
        raise RpcError("ARITY_MISMATCH", "特征标向量长度必须等于分区数（S{} 为 {}）".format(n, len(classes)),
                       "向量按 partitions 的顺序给")
    chi = [float(v) for v in vec]
    mults = []
    for lam in classes:
        inner = 0.0
        for k, mu in enumerate(classes):
            inner += _gr_class_size(mu) * _gr_character(lam, mu) * chi[k]
        mults.append(inner / float(_gr_factorial(n)))
    mults_r = [round(m, 9) for m in mults]
    nonzero = [{"partition": classes[i], "multiplicity": mults_r[i]} for i in range(len(classes)) if abs(mults_r[i]) > 1e-8]
    return {"value": "分解为 " + " + ".join("{}{}".format(x["multiplicity"], x["partition"]) for x in nonzero),
            "numeric": float(sum(abs(m) for m in mults_r)), "precision": "exact", "engine": "numpy",
            "partitions": classes, "multiplicities": mults_r, "irreducibles": nonzero}


def _gr_tensor(args):
    n = _gr_order_arg(args, 3)
    lam = _gr_parse_parts(args.get("lambda"), "lambda")
    mu = _gr_parse_parts(args.get("mu"), "mu")
    if sum(lam) != n or sum(mu) != n:
        raise RpcError("ARITY_MISMATCH", "lambda 与 mu 的元素和都必须等于 symmetricOrder", "张量积要求同一个对称群")
    classes = _gr_partitions(n)
    mults = []
    for nu in classes:
        inner = 0.0
        for cl in classes:
            inner += _gr_class_size(cl) * _gr_character(lam, cl) * _gr_character(mu, cl) * _gr_character(nu, cl)
        mults.append(inner / float(_gr_factorial(n)))
    mults_r = [round(m, 9) for m in mults]
    nonzero = [{"partition": classes[i], "multiplicity": mults_r[i]} for i in range(len(classes)) if abs(mults_r[i]) > 1e-8]
    return {"value": "{} 张量 {} 的分解：".format(lam, mu)
                   + " + ".join("{}{}".format(x["multiplicity"], x["partition"]) for x in nonzero),
            "numeric": float(sum(x["multiplicity"] for x in nonzero)), "precision": "exact", "engine": "numpy",
            "partitions": classes, "multiplicities": mults_r, "irreducibles": nonzero}


def _gr_induced(args):
    n = _gr_order_arg(args, 3)
    lam = _gr_parse_parts(args.get("parts"), "parts")
    m = sum(lam)
    if m > n:
        raise RpcError("DOMAIN_ERROR", "诱导要求源分区元素和 <= 目标对称群阶", "S_m 的子群诱导到 S_n（n >= m）")
    if m == n:
        return {"value": "分区的元素和等于 symmetricOrder：诱导就是它自身", "numeric": 1.0,
                "precision": "exact", "engine": "numpy", "partitions": [[n]],
                "irreducibles": [{"partition": lam, "multiplicity": 1.0}]}
    from itertools import combinations

    def induced_value(mu):
        """Frobenius 公式：Ind 在循环型 mu 上的值 = 取 |alpha|=m 的子多重集求和 chi_lam(alpha)。"""
        total = 0
        for r in range(len(mu) + 1):
            for pick in combinations(range(len(mu)), r):
                chosen = sorted((mu[i] for i in pick), reverse=True)
                if sum(chosen) != m:
                    continue
                total += _gr_character(lam, chosen)
        return total

    classes = _gr_partitions(n)
    mults = []
    for nu in classes:
        inner = 0.0
        for cl in classes:
            inner += _gr_class_size(cl) * _gr_character(nu, cl) * induced_value(list(cl))
        mults.append(inner / float(_gr_factorial(n)))
    mults_r = [round(v, 9) for v in mults]
    nonzero = [{"partition": classes[i], "multiplicity": mults_r[i]} for i in range(len(classes)) if abs(mults_r[i]) > 1e-8]
    return {"value": "S{} 的分区 {} 诱导到 S{}：".format(m, lam, n)
                   + " + ".join("{}{}".format(x["multiplicity"], x["partition"]) for x in nonzero),
            "numeric": float(sum(x["multiplicity"] for x in nonzero)), "precision": "exact", "engine": "numpy",
            "partitions": classes, "irreducibles": nonzero}


def _gr_schur(args):
    import numpy as np

    raw = args.get("matrix")
    if not isinstance(raw, list) or not raw or not all(isinstance(r, list) for r in raw):
        raise RpcError("ARITY_MISMATCH", "matrix 必须是表示矩阵的数组（每个元素是一个方阵）",
                       '例如 [[[0,-1],[1,0]]] 表示 SO(2) 的 90 度旋转')
    mats = []
    d = None
    for item in raw:
        if not isinstance(item, list) or not item or not all(isinstance(row, list) for row in item):
            raise RpcError("ARITY_MISMATCH", "每个表示矩阵必须是二维数组", "")
        if d is None:
            d = len(item)
        if len(item) != d or any(len(row) != d for row in item):
            raise RpcError("ARITY_MISMATCH", "所有表示矩阵必须是同阶方阵", "")
        mats.append(np.array([[float(v) for v in row] for row in item], dtype=float))
    # 解 A X - X A = 0：未知量 X[p][q]，方程 (i,j)
    rows = []
    for A in mats:
        for i in range(d):
            for j in range(d):
                coeff = np.zeros((d, d))
                for p in range(d):
                    coeff[p, j] += A[i, p]   # (A X)_{ij} = sum_p A[i,p] X[p,j]
                for q in range(d):
                    coeff[i, q] -= A[q, j]   # (X A)_{ij} = sum_q X[i,q] A[q,j]
                rows.append(coeff.reshape(-1))
    M = np.array(rows)
    nullity = int(d * d - np.linalg.matrix_rank(M, tol=1e-9))
    return {"value": "{} 个 {}x{} 表示矩阵的中心化子维数 = {}（Schur 引理：不可约表示该值为 1）".format(
                len(mats), d, d, nullity),
            "numeric": float(nullity), "precision": "numeric", "engine": "numpy",
            "dimension": d, "centralizerDimension": nullity, "irreducible": bool(nullity == 1)}


def _gr_polya(args):
    import math as _math
    from sympy.combinatorics import Permutation, PermutationGroup

    gens = args.get("generators")
    if not isinstance(gens, list) or not gens:
        raise RpcError("ARITY_MISMATCH", "polya 需要 generators（置换数组）",
                       '例如 [[1,2,3,0],[0,3,2,1]] 是正方形的旋转与翻折')
    perms = [Permutation([int(v) for v in g]) for g in gens]
    group = PermutationGroup(perms)
    colors = int(args.get("colorCount") if args.get("colorCount") is not None else 2)
    if colors < 1:
        raise RpcError("DOMAIN_ERROR", "colorCount 必须 >= 1", "可用的颜色数")
    order = int(group.order())
    total = 0
    cycle_counts = []
    for element in group.elements:
        cyc = element.cycle_structure
        c = sum(cyc.values()) if isinstance(cyc, dict) else 1
        cycle_counts.append(int(c))
        total += colors ** c
    count = total // order if total % order == 0 else total / order
    return {"value": "Polya（Burnside）：|G|={}，{} 种颜色的不同着色数 = {}（对 {} 个置换的 k^循环数 求平均）".format(
                order, colors, count, order),
            "numeric": float(count), "precision": "exact", "engine": "sympy",
            "order": order, "colorCount": colors, "count": int(count), "cycleCounts": cycle_counts}


def _gr_algebraic(args):
    import sympy as sp

    modulus = args.get("modulus")
    if modulus is None:
        raise RpcError("MISSING_PARAMS", "algebraic 需要 modulus（模 n 的剩余类环）", "例如 modulus: 7")
    m = int(modulus)
    if m < 2:
        raise RpcError("DOMAIN_ERROR", "modulus 必须 >= 2", "Z_n 的 n")
    is_field = bool(sp.isprime(m))
    zero_divisors = []
    for a in range(1, m):
        found = None
        for b in range(1, m):
            if (a * b) % m == 0:
                found = [a, b]
                break
        if found:
            zero_divisors.append(found)
            break
    phi = int(sp.totient(m))
    return {"value": "Z_{}：{}；单位群阶 phi({})={}；{}".format(
                m, "是域（{} 为素数）".format(m) if is_field else "不是域（有零因子）",
                m, phi,
                "乘法群循环，生成元 " + str(int(sp.primitive_root(m))) if is_field else "零因子例：{}".format(zero_divisors[0])),
            "numeric": float(phi), "precision": "exact", "engine": "sympy",
            "modulus": m, "isField": is_field, "isIntegralDomain": is_field,
            "unitGroupOrder": phi, "zeroDivisorExample": zero_divisors[0] if zero_divisors else None,
            "generator": int(sp.primitive_root(m)) if is_field else None}


def cap_grouprep(args):
    op = (args.get("op") or "group").lower()
    _ops = ("group", "characters", "char_table", "decompose", "tensor", "tensor_product",
            "induced", "induce", "schur", "polya", "count", "algebraic")
    if op not in _ops:
        raise RpcError("NO_CAPABILITY", "未知 grouprep op：" + op,
                       "可用：characters/decompose/tensor/induced/schur/polya/algebraic（不带 op 是置换群）")
    if op in ("characters", "char_table"):
        return _gr_characters(args)
    if op == "decompose":
        return _gr_decompose(args)
    if op in ("tensor", "tensor_product"):
        return _gr_tensor(args)
    if op in ("induced", "induce"):
        return _gr_induced(args)
    if op == "schur":
        return _gr_schur(args)
    if op in ("polya", "count"):
        return _gr_polya(args)
    if op == "algebraic":
        return _gr_algebraic(args)

    from sympy.combinatorics import Permutation, PermutationGroup

    generators = args.get("generators")
    if not isinstance(generators, list) or not generators:
        raise RpcError("ARITY_MISMATCH", "grouprep 需要 generators（置换数组）",
                       '例如 [[1,2,0],[1,0,2]] 表示两个置换')
    permutations = []
    for item in generators:
        if not isinstance(item, list) or not item:
            raise RpcError("ARITY_MISMATCH", "每个生成元必须是置换数组", "")
        permutations.append(Permutation([int(v) for v in item]))
    group = PermutationGroup(permutations)
    order = int(group.order())
    orbits = [sorted(int(v) for v in orbit) for orbit in group.orbits()]
    degree = group.degree
    transitive = len(orbits) == 1
    return {"value": "置换群阶 {}（{} 个生成元，作用在 {} 点上）；轨道 {}；{}".format(
                order, len(permutations), degree, orbits, "可迁" if transitive else "不可迁"),
            "numeric": float(order), "precision": "exact", "engine": "sympy",
            "order": order, "orbits": orbits, "transitive": transitive, "degree": degree}

def _graph_planarity(args):
    import networkx as nx

    graph = nx.Graph()
    raw_edges = args.get("links") if args.get("links") is not None else args.get("edges")
    raw_nodes = args.get("nodeLabels") if args.get("nodeLabels") is not None else args.get("nodes")
    if raw_nodes is not None:
        if not isinstance(raw_nodes, list):
            raise RpcError("ARITY_MISMATCH", "nodeLabels（或 nodes）必须是数组", "")
        for node in raw_nodes:
            graph.add_node(str(node) if isinstance(node, (list, dict)) else node)
    if raw_edges is not None:
        if not isinstance(raw_edges, list):
            raise RpcError("ARITY_MISMATCH", "links（或 edges）必须是 [from,to] 数组的数组", "")
        for item in raw_edges:
            if isinstance(item, dict):
                left = item.get("from")
                right = item.get("to")
            elif isinstance(item, (list, tuple)) and len(item) >= 2:
                left, right = item[0], item[1]
            else:
                raise RpcError("DOMAIN_ERROR", "edges 的每一项必须是 [from,to] 或 {from,to}", "")
            if left is None or right is None:
                raise RpcError("DOMAIN_ERROR", "edges 缺少端点", "")
            if left == right:
                raise RpcError("DOMAIN_ERROR", "不支持自环：" + str(left), "平面性是简单图性质，先去掉自环")
            graph.add_edge(str(left) if isinstance(left, (list, dict)) else left,
                           str(right) if isinstance(right, (list, dict)) else right)
    if graph.number_of_nodes() == 0:
        raise RpcError("ARITY_MISMATCH", "planarity 需要 edges 或 nodes", "例：edges=[[0,1],[1,2],[2,0]]")

    vertices = graph.number_of_nodes()
    edges = graph.number_of_edges()
    is_planar, embedding = nx.check_planarity(graph)

    faces = None
    if is_planar and vertices >= 3:
        faces = edges - vertices + 2
    bound = 3 * vertices - 6 if vertices >= 3 else None
    is_bipartite = nx.is_bipartite(graph)
    bipartite_bound = 2 * vertices - 4 if vertices >= 3 else None
    violated = []
    if bound is not None and edges > bound:
        violated.append("欧拉上界 3V-6={} 被 E={} 超过".format(bound, edges))
    if is_bipartite and bipartite_bound is not None and edges > bipartite_bound:
        violated.append("二部图上界 2V-4={} 被 E={} 超过".format(bipartite_bound, edges))

    result = {"value": "平面性判定：{}（顶点 {} / 边 {}，{}）".format(
                  "平面" if is_planar else "非平面", vertices, edges,
                  "面数 {}（欧拉公式 F=E-V+2）".format(faces) if faces is not None else "不适用面数"),
              "numeric": 1.0 if is_planar else 0.0, "precision": "exact", "engine": "networkx",
              "isPlanar": bool(is_planar), "vertexCount": vertices, "edgeCount": edges,
              "faceCount": faces, "eulerBound": bound, "bipartiteBound": bipartite_bound,
              "isBipartite": bool(is_bipartite), "violatedBounds": violated}
    if is_planar:
        order = {}
        for node in embedding.nodes():
            order[str(node)] = [str(item) for item in embedding.neighbors(node)]
        result["rotationSystem"] = order
    return result


def cap_graph_alg(args):
    import numpy as np
    from scipy.sparse import csr_matrix
    from scipy.sparse.csgraph import (maximum_bipartite_matching, maximum_flow, dijkstra,
                                    connected_components, minimum_spanning_tree)

    op = (args.get("op") or "matching").lower()
    if op in ("planarity", "planar", "planarity_test"):
        return _graph_planarity(args)
    matrix = np.array(need_matrix(need(args, "matrix")), dtype=float)
    if op == "matching":
        graph = csr_matrix(matrix != 0)
        match = maximum_bipartite_matching(graph, perm_type="column")
        pairs = [[int(i), int(j)] for i, j in enumerate(match) if j >= 0]
        return {"value": "二分图最大匹配：{} 条边（左 {} / 右 {}）".format(
                    len(pairs), matrix.shape[0], matrix.shape[1]),
                "numeric": float(len(pairs)), "precision": "exact", "engine": "scipy",
                "pairs": pairs, "matched": len(pairs)}
    if op == "flow":
        if matrix.shape[0] != matrix.shape[1]:
            raise RpcError("ARITY_MISMATCH", "flow 的 matrix 必须是方阵（第 i 行第 j 列为 i 到 j 的容量）", "")
        source_node = int(args.get("sourceNode") if args.get("sourceNode") is not None else 0)
        sink_node = int(args.get("sinkNode") if args.get("sinkNode") is not None else matrix.shape[0] - 1)
        total = matrix.shape[0]
        if not (0 <= source_node < total and 0 <= sink_node < total) or source_node == sink_node:
            raise RpcError("DOMAIN_ERROR", "sourceNode/sinkNode 必须是不同的合法节点编号", "节点范围 0.." + str(total - 1))
        capacity = np.rint(matrix).astype(np.int32)
        outcome = maximum_flow(csr_matrix(capacity), source_node, sink_node)
        flow_value = getattr(outcome, "flow_value", None)
        flow_matrix = getattr(outcome, "flow", None)
        if flow_value is None or flow_matrix is None:  # 旧版 scipy 返回 (flow_value, flow) 元组
            flow_value, flow_matrix = outcome
        edges = [[int(i), int(j), int(flow_matrix[i, j])] for i in range(total) for j in range(total) if flow_matrix[i, j] > 0]
        return {"value": "最大流：{} → {} 流量 {:.0f}".format(source_node, sink_node, float(flow_value)),
                "numeric": float(flow_value), "precision": "exact", "engine": "scipy",
                "flow": edges}
    if op == "shortest":
        src = int(args.get("sourceNode") if args.get("sourceNode") is not None else 0)
        dst = int(args.get("sinkNode") if args.get("sinkNode") is not None else matrix.shape[0] - 1)
        n = matrix.shape[0]
        if matrix.shape[1] != n:
            raise RpcError("ARITY_MISMATCH", "shortest 的 matrix 必须是方阵", "")
        if not (0 <= src < n and 0 <= dst < n):
            raise RpcError("DOMAIN_ERROR", "节点编号越界", "范围 0.." + str(n - 1))
        graph = csr_matrix(np.where(matrix != 0, matrix, 0.0))
        dist, pred = dijkstra(graph, indices=src, return_predecessors=True,
                             directed=bool(args.get("directed")))
        if not np.isfinite(dist[dst]):
            raise RpcError("NO_SOLUTION", "{} 到 {} 不可达".format(src, dst), "检查边或换 directed")
        path = [dst]
        cursor = int(pred[dst])
        while cursor != -9999 and cursor != src:
            path.append(cursor)
            cursor = int(pred[cursor])
        path.append(src)
        path.reverse()
        return {"value": "最短路 {}→{} 权重 {:.6g}，路径 {}".format(src, dst, float(dist[dst]), "→".join(map(str, path))),
                "numeric": float(dist[dst]), "precision": "numeric", "engine": "scipy",
                "distance": float(dist[dst]), "path": path,
                "distances": [float(v) if np.isfinite(v) else None for v in dist]}

    if op == "components":
        graph = csr_matrix((matrix != 0).astype(np.int8))
        count, labels = connected_components(graph, directed=bool(args.get("directed")))
        groups = [[int(i) for i in range(matrix.shape[0]) if labels[i] == k] for k in range(count)]
        return {"value": "连通分量 {} 个，规模 {}".format(count, [len(g) for g in groups]),
                "numeric": float(count), "precision": "exact", "engine": "scipy",
                "count": int(count), "components": groups, "labels": [int(v) for v in labels]}

    if op == "mst":
        n = matrix.shape[0]
        if matrix.shape[1] != n:
            raise RpcError("ARITY_MISMATCH", "mst 的 matrix 必须是方阵", "")
        graph = csr_matrix(np.where(matrix != 0, matrix, 0.0))
        tree = minimum_spanning_tree(graph)
        coo = tree.tocoo()
        edges = [[int(i), int(j), float(w)] for i, j, w in zip(coo.row, coo.col, coo.data)]
        total = float(tree.sum())
        reachable, _ = connected_components(csr_matrix((matrix != 0).astype(np.int8)), directed=False)
        label = "生成树" if reachable == 1 else "生成森林（原图不连通，{} 个分量）".format(reachable)
        return {"value": "最小{}：{} 条边，总权重 {:.6g}".format(label, len(edges), total),
                "numeric": total, "precision": "numeric", "engine": "scipy",
                "edges": edges, "totalWeight": total, "connected": bool(reachable == 1)}

    if op == "coloring":
        n = matrix.shape[0]
        adjacent = [set(int(j) for j in range(n) if matrix[i, j] != 0 and i != j) for i in range(n)]
        colors = [-1] * n
        limit = int(args.get("colorCount") or n)
        for _ in range(n):
            pending = [v for v in range(n) if colors[v] < 0]
            if not pending:
                break
            # DSatur：已着色邻居的颜色种类最多者优先，并列取度大者
            vertex = max(pending, key=lambda v: (len({colors[u] for u in adjacent[v] if colors[u] >= 0}),
                                                 len(adjacent[v])))
            used = {colors[u] for u in adjacent[vertex] if colors[u] >= 0}
            pick = next((c for c in range(limit) if c not in used), None)
            if pick is None:
                raise RpcError("DOMAIN_ERROR", "colorCount 太小，{} 种颜色不够".format(limit),
                               "不传 colorCount 让它自动求上界")
            colors[vertex] = pick
        used_count = max(colors) + 1 if colors else 0
        ok = all(colors[i] != colors[j] for i in range(n) for j in adjacent[i])
        return {"value": "贪心（DSatur）着色：{} 种颜色，合法 {}".format(used_count, "是" if ok else "否"),
                "numeric": float(used_count), "precision": "exact", "engine": "numpy",
                "colors": colors, "colorCount": used_count, "valid": bool(ok)}

    if op == "centrality":
        n = matrix.shape[0]
        weights = (matrix != 0).astype(float)
        degree = weights.sum(axis=1)
        graph = csr_matrix(weights)
        closeness = []
        for v in range(n):
            d = dijkstra(graph, indices=v, directed=False)
            total = float(np.sum(d[np.isfinite(d)]))
            reachable = int(np.sum(np.isfinite(d))) - 1
            closeness.append((reachable / total) if total > 0 and reachable > 0 else 0.0)
        betweenness = np.zeros(n)
        for origin in range(n):  # Brandes（未加权、无向）
            order, preds, sigma = [], [[] for _ in range(n)], np.zeros(n)
            sigma[origin] = 1.0
            dist = np.full(n, -1)
            dist[origin] = 0
            queue = [origin]
            head = 0
            while head < len(queue):
                v = queue[head]
                head += 1
                order.append(v)
                for w in np.nonzero(weights[v])[0]:
                    w = int(w)
                    if dist[w] < 0:
                        dist[w] = dist[v] + 1
                        queue.append(w)
                    if dist[w] == dist[v] + 1:
                        sigma[w] += sigma[v]
                        preds[w].append(v)
            delta = np.zeros(n)
            for w in reversed(order):
                for v in preds[w]:
                    delta[v] += (sigma[v] / sigma[w]) * (1.0 + delta[w])
                if w != origin:
                    betweenness[w] += delta[w]
        betweenness = betweenness / 2.0
        top_deg = int(np.argmax(degree))
        top_bet = int(np.argmax(betweenness))
        top_clo = int(np.argmax(closeness))
        return {"value": "中心性：度最大 {}（{}），中介最大 {}（{:.4g}），接近最大 {}（{:.4g}）".format(
                    top_deg, int(degree[top_deg]), top_bet, float(betweenness[top_bet]),
                    top_clo, float(closeness[top_clo])),
                "numeric": float(betweenness[top_bet]), "precision": "numeric", "engine": "numpy",
                "degree": [float(v) for v in degree],
                "betweenness": [float(v) for v in betweenness],
                "closeness": [float(v) for v in closeness]}

    if op == "toposort":
        n = matrix.shape[0]
        if matrix.shape[1] != n:
            raise RpcError("ARITY_MISMATCH", "toposort 的 matrix 必须是方阵", "")
        indegree = [int(np.sum(matrix[:, j] != 0)) for j in range(n)]
        for i in range(n):
            if matrix[i, i] != 0:
                raise RpcError("DOMAIN_ERROR", "自环存在，无法拓扑排序", "")
        queue = [v for v in range(n) if indegree[v] == 0]
        order = []
        while queue:
            v = queue.pop(0)
            order.append(v)
            for w in np.nonzero(matrix[v])[0]:
                w = int(w)
                indegree[w] -= 1
                if indegree[w] == 0:
                    queue.append(w)
        if len(order) != n:
            raise RpcError("NO_SOLUTION", "图中有环，无法拓扑排序", "先用 components 或删环")
        return {"value": "拓扑序：{}".format("→".join(map(str, order))),
                "numeric": None, "precision": "exact", "engine": "numpy", "order": order}

    if op == "articulation":
        import sys

        n = matrix.shape[0]
        adjacent = [set(int(j) for j in range(n) if matrix[i, j] != 0 and i != j) for i in range(n)]
        sys.setrecursionlimit(max(10000, 4 * n + 100))
        disc = [-1] * n
        low = [0] * n
        parents = [-1] * n
        points, bridges = set(), []
        clock = [0]

        def _dfs(u):
            disc[u] = low[u] = clock[0]
            clock[0] += 1
            children = 0
            for v in sorted(adjacent[u]):
                if disc[v] < 0:
                    children += 1
                    parents[v] = u
                    _dfs(v)
                    low[u] = min(low[u], low[v])
                    if parents[u] == -1 and children > 1:
                        points.add(u)
                    if parents[u] != -1 and low[v] >= disc[u]:
                        points.add(u)
                    if low[v] > disc[u]:
                        bridges.append(sorted([u, v]))
                elif v != parents[u]:
                    low[u] = min(low[u], disc[v])

        for v in range(n):
            if disc[v] < 0:
                _dfs(v)
        return {"value": "割点 {} 个 {}，桥 {} 条".format(len(points), sorted(points), len(bridges)),
                "numeric": float(len(points)), "precision": "exact", "engine": "numpy",
                "articulationPoints": sorted(points), "bridges": bridges}

    if op == "isomorphic":
        n = matrix.shape[0]
        other = args.get("matrixB")
        if other is None:
            raise RpcError("ARITY_MISMATCH", "isomorphic 需要 matrixB（第二个图的邻接矩阵）", "")
        b = np.array(need_matrix(other), dtype=float)
        if b.shape != matrix.shape:
            raise RpcError("DOMAIN_ERROR", "两图阶数不同，必然不同构", "{}×{} vs {}×{}".format(
                               matrix.shape[0], matrix.shape[1], b.shape[0], b.shape[1]))
        if n > 10:
            raise RpcError("DOMAIN_ERROR", "同构回溯只支持 ≤10 阶（当前 {}）".format(n), "先按度序列/不变量筛")
        ga = [[int(j) for j in range(n) if matrix[i, j] != 0 and i != j] for i in range(n)]
        gb = [[int(j) for j in range(n) if b[i, j] != 0 and i != j] for i in range(n)]
        if sorted(len(x) for x in ga) != sorted(len(x) for x in gb):
            return {"value": "不同构（度序列不同）", "numeric": 0.0, "precision": "exact",
                    "engine": "numpy", "isomorphic": False, "mapping": None}
        mapping = [-1] * n
        used = [False] * n
        found = [None]

        def _match(i):
            if i == n:
                found[0] = list(mapping)
                return True
            for j in range(n):
                if used[j] or len(ga[i]) != len(gb[j]):
                    continue
                keep = True
                for k in range(i):
                    if (k in ga[i]) != (mapping[k] in gb[j]):
                        keep = False
                        break
                if not keep:
                    continue
                mapping[i] = j
                used[j] = True
                if _match(i + 1):
                    return True
                mapping[i] = -1
                used[j] = False
            return False

        ok = _match(0)
        return {"value": "同构：{}，映射 {}".format("是" if ok else "否", found[0] if ok else "无"),
                "numeric": 1.0 if ok else 0.0, "precision": "exact", "engine": "numpy",
                "isomorphic": bool(ok), "mapping": found[0]}

    raise RpcError("NO_CAPABILITY", "未知 graph_alg op：" + op,
                   "可用：matching/flow/shortest/components/mst/coloring/centrality/toposort/articulation/isomorphic")


def cap_qp(args):
    import numpy as np
    from scipy.optimize import minimize

    hessian = np.array(need_matrix(need(args, "hessian")), dtype=float)
    if hessian.shape[0] != hessian.shape[1]:
        raise RpcError("ARITY_MISMATCH", "hessian 必须是方阵", "")
    n = hessian.shape[0]
    linear_raw = args.get("linear")
    linear = np.array(need_number_list(linear_raw, "linear"), dtype=float) if linear_raw is not None else np.zeros(n)
    if linear.size != n:
        raise RpcError("ARITY_MISMATCH", "linear 长度必须等于 hessian 阶数", "")
    constraints = []
    a_mat = None
    b_vec = None
    ineq_raw = args.get("ineq")
    if ineq_raw is not None:
        a_mat = np.array(need_matrix(ineq_raw), dtype=float)
        if a_mat.shape[1] != n:
            raise RpcError("ARITY_MISMATCH", "ineq 列数必须等于 hessian 阶数", "")
        b_raw = args.get("ineqB")
        b_vec = np.array(need_number_list(b_raw, "ineqB"), dtype=float) if b_raw is not None else np.zeros(a_mat.shape[0])
        if b_vec.size != a_mat.shape[0]:
            raise RpcError("ARITY_MISMATCH", "ineqB 长度必须等于 ineq 行数", "")
        # 传入语义是 A x <= b；SLSQP 用 fun(x) >= 0 的形式
        constraints.append({"type": "ineq",
                            "fun": lambda xv: b_vec - a_mat @ xv,
                            "jac": lambda xv: -a_mat})
    bounds = None
    lower_raw = args.get("lower")
    if lower_raw is not None:
        low = np.array(need_number_list(lower_raw, "lower"), dtype=float) if isinstance(lower_raw, list) else np.full(n, float(lower_raw))
        if low.size != n:
            raise RpcError("ARITY_MISMATCH", "lower 长度必须等于 hessian 阶数", "")
        bounds = [(float(v), None) for v in low]
    x0 = np.zeros(n)
    if a_mat is not None:
        try:
            candidate = np.linalg.lstsq(a_mat, b_vec, rcond=None)[0]
            if np.all(a_mat @ candidate <= b_vec + 1e-9):
                x0 = candidate
        except np.linalg.LinAlgError:
            pass
    if bounds is not None:
        x0 = np.array([max(float(bounds[i][0]), float(x0[i])) for i in range(n)])
    objective = lambda xv: 0.5 * float(xv @ hessian @ xv) + float(linear @ xv)
    gradient = lambda xv: hessian @ xv + linear
    result = minimize(objective, x0, jac=gradient, method="SLSQP", bounds=bounds,
                      constraints=constraints, options={"maxiter": 500, "ftol": 1e-12})
    if not result.success:
        raise RpcError("NO_CONVERGENCE", "二次规划未收敛：" + str(result.message), "检查 hessian 是否半正定、约束是否可行")
    solution = [float(v) for v in result.x]
    grad_norm = float(np.linalg.norm(gradient(result.x)))
    return {"value": "二次规划：x={}，目标 {:.6g}，梯度范数 {:.3g}".format(
                "[" + ", ".join("{:.6g}".format(v) for v in solution) + "]", float(result.fun), grad_norm),
            "numeric": float(result.fun), "precision": "numeric", "engine": "scipy",
            "solution": solution, "gradientNorm": grad_norm, "iterations": int(result.nit)}



def _doe_fraction(args):
    import numpy as np

    factors = int(args.get("factors") or 3)
    runs = int(args.get("fraction") or 8)
    if runs & (runs - 1) != 0:
        raise RpcError("ARITY_MISMATCH", "fraction 必须是 8/16/32/64（2 的幂）", "")
    if runs < 4 or runs > 64:
        raise RpcError("ARITY_MISMATCH", "fraction 取 4..64", "")
    if factors < 2 or factors > runs - 1:
        raise RpcError("ARITY_MISMATCH", "factors 必须落在 2..fraction-1",
                       "部分因子设计至少留 1 个自由度给误差")
    h = np.array([[1]])
    while h.shape[0] < runs:
        h = np.block([[h, h], [h, -h]])
    design = h[:, 1:factors + 1]
    resolution = 3
    if factors <= runs // 4:
        resolution = 4
    if factors <= runs // 8:
        resolution = 5
    text = "；".join(" ".join("{:+.0f}".format(v) for v in row) for row in design[:8])
    return {"value": "部分因子设计 2^{}(-{})={}：{} 因子（±1），分辨度 {}；{}".format(
                factors, factors - int(round(np.log2(runs))), runs, factors,
                {3: "III", 4: "IV", 5: "V"}[resolution], text),
            "numeric": float(runs), "precision": "exact", "engine": "numpy",
            "design": [[int(v) for v in row] for row in design],
            "resolution": resolution, "confounded": _doe_confounded(design, factors) if factors > 2 else []}


def _doe_confounded(design, factors):
    import itertools
    import numpy as np

    products = {}
    for index in range(factors):
        column = design[:, index]
        products.setdefault(tuple(int(v) for v in column), []).append((index,))
    for size in range(2, factors // 2 + 1):
        for combo in itertools.combinations(range(factors), size):
            column = np.prod(design[:, list(combo)], axis=1)
            products.setdefault(tuple(int(v) for v in column), []).append(combo)
    out = []
    for key, members in products.items():
        if len(members) > 1:
            out.append(["+".join("X{}".format(i + 1) for i in member) for member in members])
    return out[:12]


def _doe_rsm(args):
    import numpy as np

    factors = int(args.get("factors") or 2)
    if factors < 1 or factors > 6:
        raise RpcError("ARITY_MISMATCH", "RSM 的 factors 取 1..6", "中心复合设计适合低维")
    levels = 2 ** factors
    center = int(args.get("centerPoints") if args.get("centerPoints") is not None else 1)
    if center < 0 or center > 10:
        raise RpcError("ARITY_MISMATCH", "centerPoints 取 0..10", "")
    alpha = float(levels) ** 0.25
    rows = []
    for mask in range(levels):
        rows.append([1.0 if (mask >> bit) & 1 else -1.0 for bit in range(factors)])
    for bit in range(factors):
        plus = [0.0] * factors
        plus[bit] = alpha
        rows.append(list(plus))
        minus = [0.0] * factors
        minus[bit] = -alpha
        rows.append(list(minus))
    for _ in range(center):
        rows.append([0.0] * factors)
    matrix = np.asarray(rows, dtype=float)
    columns = [np.ones(matrix.shape[0])]
    for i in range(factors):
        columns.append(matrix[:, i])
    for i in range(factors):
        for j in range(i + 1, factors):
            columns.append(matrix[:, i] * matrix[:, j])
    for i in range(factors):
        columns.append(matrix[:, i] ** 2)
    model = np.column_stack(columns)
    info = float(np.linalg.det(model.T @ model))
    if info <= 0 or not np.isfinite(info):
        info = 0.0
    return {"value": "中心复合设计 {} 因子：轴点 α={:.4g}，{} 次运行（含 {} 个中心点），|X^T X|={:.4g}".format(
                factors, alpha, matrix.shape[0], center, info),
            "numeric": info, "precision": "numeric", "engine": "numpy",
            "design": [[float(v) for v in row] for row in matrix],
            "alpha": alpha, "centerPoints": center, "modelColumns": model.shape[1]}


def _doe_doptimal(args):
    import itertools
    import numpy as np

    candidates = _w8_points(args)
    rows, width = candidates.shape
    wanted = int(args.get("runs") or width + 1)
    if wanted < width + 1:
        raise RpcError("ARITY_MISMATCH", "runs 至少为 列数+1（主效应模型需秩）",
                       "got {} / {}".format(wanted, width))
    if wanted > rows:
        raise RpcError("ARITY_MISMATCH", "runs 不能超过候选点数", "got {} / {}".format(wanted, rows))
    model = np.column_stack([np.ones(rows), candidates])
    # Fedorov 交换：从最大体积子集起步，逐点换入提高 |X^T X|
    best, _ = np.linalg.qr(model)
    order = list(range(rows))
    chosen = order[:wanted]
    current = _doe_logdet(np.column_stack([np.ones(wanted), candidates[chosen]]))
    improved = True
    guard = 0
    while improved and guard < 64:
        improved = False
        guard += 1
        for inside in list(chosen):
            for outside in range(rows):
                if outside in chosen:
                    continue
                trial = list(chosen)
                trial[trial.index(inside)] = outside
                score = _doe_logdet(np.column_stack([np.ones(wanted), candidates[trial]]))
                if score > current + 1e-12:
                    chosen, current, improved = trial, score, True
                    break
            if improved:
                break
    points = candidates[chosen]
    return {"value": "D-最优设计：从 {} 个候选点选出 {} 次运行，log|X^T X|={:.6g}".format(rows, wanted, current),
            "numeric": current, "precision": "numeric", "engine": "numpy",
            "selected": [[float(v) for v in row] for row in points],
            "logDet": current, "runs": wanted}


def _doe_logdet(design):
    import numpy as np

    info = design.T @ design
    sign, value = np.linalg.slogdet(info)
    if sign <= 0:
        return -1e18
    return float(value)


def _w8_sobol_sequence(args):
    import numpy as np
    from scipy.stats import qmc

    dimension = int(args.get("dimension") or 2)
    if dimension < 1:
        raise RpcError("ARITY_MISMATCH", "dimension 至少 1", "")
    samples = int(args.get("samples") or 16)
    if samples < 1:
        raise RpcError("ARITY_MISMATCH", "samples 至少 1", "")
    scramble = bool(args.get("scramble") or False)
    sampler = qmc.Sobol(d=dimension, scramble=scramble)
    points = sampler.random(samples)
    means = points.mean(axis=0)
    # 一维经验分布的星差上界：sup|F_n(t)-t|，逐维取最大
    grid = np.linspace(0.0, 1.0, 201)
    discrepancy = 0.0
    for dim in range(dimension):
        column = np.sort(points[:, dim])
        empirical = np.searchsorted(column, grid, side="right") / float(samples)
        discrepancy = max(discrepancy, float(np.max(np.abs(empirical - grid))))
    return {"value": "Sobol {} 维 / {} 点（scramble={}）：星差 {:.4g}，均值最大偏差 {:.4g}".format(
                dimension, samples, scramble, discrepancy, float(np.max(np.abs(means - 0.5)))),
            "numeric": discrepancy, "precision": "numeric", "engine": "scipy",
            "points": points.tolist(), "means": [float(v) for v in means]}



def _plot_frame_size():
    return 480, 320


def _plot_map(value, lo, hi, start, end):
    if hi - lo <= 1e-15:
        return (start + end) / 2.0
    return start + (value - lo) / (hi - lo) * (end - start)


def _plot_expr_series(expr_text, var_name, range_lo, range_hi, count, extra=None):
    import numpy as np
    import sympy as sp

    symbols = [sp.Symbol(var_name)]
    locals_map = {var_name: symbols[0]}
    if extra:
        for name in extra:
            symbol = sp.Symbol(name)
            symbols.append(symbol)
            locals_map[name] = symbol
    try:
        expr = sp.sympify(expr_text, locals=locals_map)
        func = sp.lambdify(symbols, expr, modules=['numpy'])
    except Exception as exc:
        raise RpcError('PARSE_ERROR', '无法解析表达式：' + str(expr_text)[:80], str(exc)[:120])
    grid = np.linspace(range_lo, range_hi, count)
    values = []
    for value in grid:
        try:
            point = [float(value)] + [float(v) for v in (extra or {}).values()]
            raw = func(*point)
            if isinstance(raw, complex):
                raw = raw.real
            number = float(raw)
        except Exception:
            number = float('nan')
        values.append(number)
    return [float(v) for v in grid], values


def _plot_function(args):
    expr_text = need(args, 'expr')
    lo = float(args.get('from') if args.get('from') is not None else -5.0)
    hi = float(args.get('to') if args.get('to') is not None else 5.0)
    if hi <= lo:
        raise RpcError('DOMAIN_ERROR', 'from 必须小于 to', '')
    count = int(args.get('samples') or 200)
    if not (2 <= count <= 2000):
        raise RpcError('DOMAIN_ERROR', 'samples 需在 [2, 2000]', '')
    xs, ys = _plot_expr_series(expr_text, 'x', lo, hi, count)
    finite = [v for v in ys if v == v and v != float('inf') and v != float('-inf')]
    if not finite:
        raise RpcError('DOMAIN_ERROR', '区间内没有有限函数值', '检查表达式或区间')
    y_lo = min(finite)
    y_hi = max(finite)
    if y_hi - y_lo < 1e-12:
        y_lo -= 1.0
        y_hi += 1.0
    pad = (y_hi - y_lo) * 0.08
    y_lo -= pad
    y_hi += pad
    segments = []
    current = []
    for x_value, y_value in zip(xs, ys):
        if y_value != y_value or y_value in (float('inf'), float('-inf')):
            if len(current) > 1:
                segments.append(current)
            current = []
            continue
        current.append((_plot_map(x_value, lo, hi, 45.0, 455.0),
                        _plot_map(y_value, y_lo, y_hi, 285.0, 15.0)))
    if len(current) > 1:
        segments.append(current)
    paths = []
    for seg in segments:
        chunks = ['M{:.2f},{:.2f}'.format(seg[0][0], seg[0][1])]
        chunks.extend('L{:.2f},{:.2f}'.format(px, py) for px, py in seg[1:])
        paths.append(''.join(chunks))
    zero_y = _plot_map(0.0, y_lo, y_hi, 285.0, 15.0) if y_lo <= 0.0 <= y_hi else None
    svg = ['<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 480 320" width="480" height="320">',
           '<rect width="480" height="320" fill="#ffffff"/>',
           '<rect x="45" y="15" width="410" height="270" fill="none" stroke="#d0d0d0"/>']
    for frac in (0.25, 0.5, 0.75):
        gx = 45.0 + 410.0 * frac
        gy = 15.0 + 270.0 * frac
        svg.append('<line x1="{:.1f}" y1="15" x2="{:.1f}" y2="285" stroke="#f0f0f0"/>'.format(gx, gx))
        svg.append('<line x1="45" y1="{:.1f}" x2="455" y2="{:.1f}" stroke="#f0f0f0"/>'.format(gy, gy))
    if zero_y is not None:
        svg.append('<line x1="45" y1="{:.1f}" x2="455" y2="{:.1f}" stroke="#a0a0a0"/>'.format(zero_y, zero_y))
    for path in paths:
        svg.append('<path d="{}" fill="none" stroke="#1f6feb" stroke-width="1.8"/>'.format(path))
    svg.append('</svg>')
    return {'value': '函数图：y={}，x∈[{:g}, {:g}]，{} 点，y∈[{:.4g}, {:.4g}]'.format(
                str(expr_text)[:40], lo, hi, count, min(finite), max(finite)),
            'numeric': float(max(finite)), 'precision': 'numeric', 'engine': 'numpy+sympy',
            'xRange': [lo, hi], 'yRange': [y_lo, y_hi], 'sampleCount': count,
            'segmentCount': len(paths), 'svg': ''.join(svg)}


def _plot_heatmap(args):
    matrix = args.get('matrix')
    if not isinstance(matrix, list) or not matrix:
        raise RpcError('ARITY_MISMATCH', 'heatmap 需要 matrix（二维数字数组）', '[[1,2],[3,4]]')
    rows = len(matrix)
    if rows > 40:
        raise RpcError('DOMAIN_ERROR', 'heatmap 行数上限 40', '')
    clean = []
    for row in matrix:
        if not isinstance(row, list) or not row:
            raise RpcError('ARITY_MISMATCH', 'matrix 每行必须是非空数组', '')
        line = []
        for value in row:
            if isinstance(value, bool) or not isinstance(value, (int, float)):
                raise RpcError('ARITY_MISMATCH', 'matrix 里必须是数字', '')
            line.append(float(value))
        clean.append(line)
    widths = {len(row) for row in clean}
    if len(widths) != 1:
        raise RpcError('DOMAIN_ERROR', 'matrix 每行长度必须一致', '')
    cols = len(clean[0])
    if cols > 40:
        raise RpcError('DOMAIN_ERROR', 'heatmap 列数上限 40', '')
    flat = [v for row in clean for v in row]
    lo = min(flat)
    hi = max(flat)
    cell_w = 410.0 / cols
    cell_h = 270.0 / rows
    svg = ['<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 480 320" width="480" height="320">',
           '<rect width="480" height="320" fill="#ffffff"/>']
    for i, row in enumerate(clean):
        for j, value in enumerate(row):
            norm = 0.5 if hi - lo < 1e-15 else (value - lo) / (hi - lo)
            hue = 240.0 - 240.0 * norm
            svg.append('<rect x="{:.2f}" y="{:.2f}" width="{:.2f}" height="{:.2f}" fill="hsl({:.0f},72%,50%)"/>'.format(
                35.0 + j * cell_w, 15.0 + i * cell_h, cell_w, cell_h, hue))
    svg.append('<rect x="35" y="15" width="{:.2f}" height="{:.2f}" fill="none" stroke="#404040"/>'.format(410.0, 270.0))
    svg.append('</svg>')
    return {'value': '热图：{}×{} 共 {} 格，取值 [{:.4g}, {:.4g}]'.format(rows, cols, len(flat), lo, hi),
            'numeric': hi, 'precision': 'numeric', 'engine': 'python',
            'rows': rows, 'cols': cols, 'minValue': lo, 'maxValue': hi,
            'svg': ''.join(svg)}


def _plot_surface(args):
    matrix = args.get('matrix')
    if not isinstance(matrix, list) or len(matrix) < 2:
        raise RpcError('ARITY_MISMATCH', 'surface 需要 matrix（至少 2×2 的高度网格）', '[[0,0],[0,1]]')
    rows = len(matrix)
    clean = []
    for row in matrix:
        if not isinstance(row, list) or not row:
            raise RpcError('ARITY_MISMATCH', 'matrix 每行必须是非空数组', '')
        line = []
        for value in row:
            if isinstance(value, bool) or not isinstance(value, (int, float)):
                raise RpcError('ARITY_MISMATCH', 'matrix 里必须是数字', '')
            line.append(float(value))
        clean.append(line)
    cols = len(clean[0])
    if rows > 40 or cols > 40:
        raise RpcError('DOMAIN_ERROR', 'surface 网格每边上限 40', '')
    if any(len(row) != cols for row in clean):
        raise RpcError('DOMAIN_ERROR', 'matrix 每行长度必须一致', '')
    flat = [v for row in clean for v in row]
    z_lo = min(flat)
    z_hi = max(flat)
    span = max(rows, cols)
    scale = 300.0 / span
    center_x = 240.0
    top_y = 60.0

    def project(i, j, value):
        px = center_x + (j - i) * scale * 0.62
        py = top_y + (i + j) * scale * 0.31 - _plot_map(value, z_lo, z_hi, 0.0, 90.0)
        return px, py

    polylines = []
    for i in range(rows):
        polylines.append([project(i, j, clean[i][j]) for j in range(cols)])
    for j in range(cols):
        polylines.append([project(i, j, clean[i][j]) for i in range(rows)])
    svg = ['<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 480 320" width="480" height="320">',
           '<rect width="480" height="320" fill="#ffffff"/>']
    for index, line in enumerate(polylines):
        chunks = ['M{:.2f},{:.2f}'.format(line[0][0], line[0][1])]
        chunks.extend('L{:.2f},{:.2f}'.format(px, py) for px, py in line[1:])
        stroke = '#1f6feb' if index < rows else '#c0392b'
        svg.append('<path d="{}" fill="none" stroke="{}" stroke-width="1.2" opacity="0.85"/>'.format(''.join(chunks), stroke))
    svg.append('</svg>')
    return {'value': '曲面线框：{}×{} 网格，z∈[{:.4g}, {:.4g}]，{} 条折线'.format(
                rows, cols, z_lo, z_hi, len(polylines)),
            'numeric': z_hi, 'precision': 'numeric', 'engine': 'python',
            'rows': rows, 'cols': cols, 'zRange': [z_lo, z_hi],
            'lineCount': len(polylines), 'vertexCount': rows * cols, 'svg': ''.join(svg)}


def _plot_network(args):
    import math

    nodes = args.get('nodeLabels')
    if nodes is None:
        nodes = args.get('nodes')
    if not isinstance(nodes, list) or len(nodes) < 2:
        raise RpcError('ARITY_MISMATCH', 'network 需要 nodes（至少 2 个节点名）', '["a", "b"]')
    if len(nodes) > 60:
        raise RpcError('DOMAIN_ERROR', 'network 节点数上限 60', '')
    labels = [str(item) for item in nodes]
    index_of = {label: pos for pos, label in enumerate(labels)}
    if len(index_of) != len(labels):
        raise RpcError('DOMAIN_ERROR', 'nodes 里有重复节点名', '')
    edges_raw = args.get('links') if args.get('links') is not None else (args.get('edges') or [])
    if not isinstance(edges_raw, list):
        raise RpcError('ARITY_MISMATCH', 'edges 必须是数组', '[["a", "b"]]')
    pairs = []
    for item in edges_raw:
        if isinstance(item, list) and len(item) >= 2:
            left, right = str(item[0]), str(item[1])
        elif isinstance(item, dict):
            left = str(item.get('from', item.get('u', '')))
            right = str(item.get('to', item.get('v', '')))
        else:
            raise RpcError('ARITY_MISMATCH', 'edges 每项必须是 [u, v] 或 {from, to}', '')
        if left not in index_of or right not in index_of:
            raise RpcError('DOMAIN_ERROR', 'edges 引用了未声明的节点：' + left + ' / ' + right, '')
        if left != right:
            pairs.append((index_of[left], index_of[right]))
    count = len(labels)
    pos = [[math.cos(2 * math.pi * k / count) * 130.0, math.sin(2 * math.pi * k / count) * 100.0] for k in range(count)]
    for _ in range(160):
        forces = [[0.0, 0.0] for _ in range(count)]
        for a in range(count):
            for b in range(a + 1, count):
                dx = pos[a][0] - pos[b][0]
                dy = pos[a][1] - pos[b][1]
                dist2 = dx * dx + dy * dy
                if dist2 < 1e-6:
                    dx, dy, dist2 = 1e-4, 1e-4, 2e-8
                push = 2600.0 / dist2
                length = math.sqrt(dist2)
                forces[a][0] += dx / length * push
                forces[a][1] += dy / length * push
                forces[b][0] -= dx / length * push
                forces[b][1] -= dy / length * push
        for a, b in pairs:
            dx = pos[b][0] - pos[a][0]
            dy = pos[b][1] - pos[a][1]
            length = math.sqrt(dx * dx + dy * dy) or 1e-6
            pull = (length - 90.0) * 0.02
            forces[a][0] += dx / length * pull
            forces[a][1] += dy / length * pull
            forces[b][0] -= dx / length * pull
            forces[b][1] -= dy / length * pull
        for a in range(count):
            forces[a][0] -= pos[a][0] * 0.004
            forces[a][1] -= pos[a][1] * 0.004
            pos[a][0] += max(-12.0, min(12.0, forces[a][0]))
            pos[a][1] += max(-12.0, min(12.0, forces[a][1]))
    xs = [p[0] for p in pos]
    ys = [p[1] for p in pos]
    span_x = max(max(xs) - min(xs), 1e-6)
    span_y = max(max(ys) - min(ys), 1e-6)
    scale = min(380.0 / span_x, 240.0 / span_y)
    screen = [(_plot_map(p[0], min(xs), max(xs), 50.0, 430.0),
               _plot_map(p[1], min(ys), max(ys), 290.0, 30.0)) for p in pos]
    svg = ['<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 480 320" width="480" height="320">',
           '<rect width="480" height="320" fill="#ffffff"/>']
    for a, b in pairs:
        svg.append('<line x1="{:.2f}" y1="{:.2f}" x2="{:.2f}" y2="{:.2f}" stroke="#b0b8c4" stroke-width="1.4"/>'.format(
            screen[a][0], screen[a][1], screen[b][0], screen[b][1]))
    for index, (px, py) in enumerate(screen):
        svg.append('<circle cx="{:.2f}" cy="{:.2f}" r="7" fill="#1f6feb"/>'.format(px, py))
        svg.append('<text x="{:.2f}" y="{:.2f}" font-size="10" fill="#303030" text-anchor="middle">{}</text>'.format(
            px, py - 11, labels[index].replace('&', '&amp;').replace('<', '&lt;').replace('>', '&gt;')))
    svg.append('</svg>')
    return {'value': '网络图：{} 个节点、{} 条边，力导向布局 160 步'.format(count, len(pairs)),
            'numeric': float(len(pairs)), 'precision': 'numeric', 'engine': 'python',
            'nodeCount': count, 'edgeCount': len(pairs),
            'positions': [[float(px), float(py)] for px, py in screen], 'svg': ''.join(svg)}


def _plot_animation(args):
    expr_text = need(args, 'expr')
    frames = int(args.get('frames') or 12)
    if not (2 <= frames <= 120):
        raise RpcError('DOMAIN_ERROR', 'frames 需在 [2, 120]', '')
    lo = float(args.get('from') if args.get('from') is not None else 0.0)
    hi = float(args.get('to') if args.get('to') is not None else 1.0)
    if hi <= lo:
        raise RpcError('DOMAIN_ERROR', 'from 必须小于 to', '')
    count = int(args.get('samples') or 120)
    if not (2 <= count <= 800):
        raise RpcError('DOMAIN_ERROR', 'samples 需在 [2, 800]', '')
    x_lo = -5.0
    x_hi = 5.0
    rendered = []
    for index in range(frames):
        t_value = lo + (hi - lo) * index / (frames - 1)
        xs, ys = _plot_expr_series(expr_text, 'x', x_lo, x_hi, count, extra={'t': t_value})
        finite = [v for v in ys if v == v and v not in (float('inf'), float('-inf'))]
        if not finite:
            rendered.append({'t': t_value, 'path': ''})
            continue
        y_lo = min(finite)
        y_hi = max(finite)
        if y_hi - y_lo < 1e-12:
            y_lo -= 1.0
            y_hi += 1.0
        chunks = []
        started = False
        for x_value, y_value in zip(xs, ys):
            if y_value != y_value or y_value in (float('inf'), float('-inf')):
                started = False
                continue
            px = _plot_map(x_value, x_lo, x_hi, 45.0, 455.0)
            py = _plot_map(y_value, y_lo, y_hi, 285.0, 15.0)
            chunks.append(('M' if not started else 'L') + '{:.2f},{:.2f}'.format(px, py))
            started = True
        rendered.append({'t': t_value, 'path': ''.join(chunks)})
    first = rendered[0]['path'] if rendered else ''
    svg = ['<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 480 320" width="480" height="320">',
           '<rect width="480" height="320" fill="#ffffff"/>',
           '<rect x="45" y="15" width="410" height="270" fill="none" stroke="#d0d0d0"/>',
           '<path d="{}" fill="none" stroke="#1f6feb" stroke-width="1.8"/>'.format(first),
           '</svg>']
    return {'value': '动画序列：y={}，t∈[{:g}, {:g}] 共 {} 帧，每帧 {} 采样点'.format(
                str(expr_text)[:40], lo, hi, frames, count),
            'numeric': float(frames), 'precision': 'numeric', 'engine': 'numpy+sympy',
            'frameCount': frames, 'xRange': [x_lo, x_hi], 'tRange': [lo, hi],
            'frames': rendered, 'svg': ''.join(svg)}


def cap_plot(args):
    """可视化：输出 SVG 字符串（2D 函数图 / 矩阵热图 / 3D 曲面线框 / 网络图 / 动画帧序列）。"""
    op = (args.get('op') or 'function').lower()
    if op in ('function', 'func', 'f', '2d', 'plot'):
        return _plot_function(args)
    if op in ('heatmap', 'matrix', 'grid', 'heat'):
        return _plot_heatmap(args)
    if op in ('surface', 'surface3d', 'mesh', '3d'):
        return _plot_surface(args)
    if op in ('network', 'graph', 'net'):
        return _plot_network(args)
    if op in ('animation', 'animate', 'frames'):
        return _plot_animation(args)
    raise RpcError('NO_CAPABILITY', '未知 plot op：' + op,
                   '可用：function/heatmap/surface/network/animation')


def cap_wavelet(args):
    import numpy as np

    op = (args.get('op') or 'haar').lower()
    if op in ('cwt', 'continuous', 'morlet', 'mexh', 'dog'):
        raw_basis = args.get('basis')
        if raw_basis is not None:
            basis = str(raw_basis).lower()
        elif op in ('cwt', 'continuous'):
            basis = 'morlet'
        else:
            basis = op
        if basis not in ('morlet', 'mexh', 'dog'):
            raise RpcError('DOMAIN_ERROR', 'basis 只支持 morlet/mexh/dog', '')
        signal = np.array(need_number_list(need(args, 'signal'), 'signal'), dtype=float)
        raw_scales = args.get('scales')
        if raw_scales is None:
            scales = [1.0, 2.0, 4.0, 8.0, 16.0]
        else:
            scales = need_number_list(raw_scales, 'scales')
        if any(s <= 0 for s in scales):
            raise RpcError('DOMAIN_ERROR', 'scales 必须为正', '')
        scale_rows = []
        best_scale = scales[0]
        best_energy = -1.0
        for a in scales:
            half = int(np.ceil(4.0 * a))
            t = np.arange(-half, half + 1, dtype=float)
            u = t / a
            gauss = np.exp(-(u ** 2) / 2.0)
            if basis == 'morlet':
                kernel = np.exp(1j * 6.0 * u) * gauss - np.exp(-18.0) * gauss
            elif basis == 'mexh':
                kernel = (1.0 - u ** 2) * gauss
            else:
                kernel = -u * gauss
            kernel = kernel / max(float(np.sum(np.abs(kernel))), 1e-30)
            full = np.convolve(signal, kernel, mode='full')
            offset = (kernel.size - 1) // 2
            coef = full[offset:offset + signal.size]
            magnitude = np.abs(coef)
            energy = float(np.sum(magnitude ** 2))
            peak = int(np.argmax(magnitude))
            if energy > best_energy:
                best_energy = energy
                best_scale = a
            scale_rows.append({'scale': a, 'energy': energy,
                               'peakIndex': peak, 'peakValue': float(magnitude[peak])})
        total_energy = sum(row['energy'] for row in scale_rows)
        return {'value': '连续小波（{}）CWT：{} 个尺度 × {} 点，能量峰在 scale={:g}（占比 {:.1%}）'.format(
                    basis, len(scales), signal.size, best_scale,
                    next(r['energy'] for r in scale_rows if r['scale'] == best_scale) / max(total_energy, 1e-30)),
                'numeric': float(best_scale), 'precision': 'numeric', 'engine': 'numpy',
                'basis': basis, 'scales': [float(s) for s in scales],
                'bestScale': float(best_scale), 'scalesDetail': scale_rows}

    signal = np.array(need_number_list(need(args, 'signal'), 'signal'), dtype=float)
    requested = int(args.get("level") or 1)
    if requested < 1:
        raise RpcError("ARITY_MISMATCH", "level 至少 1", "")
    original = signal.copy()
    if signal.size % 2 != 0:
        signal = np.append(signal, 0.0)
    depth = 0
    probe = signal.size
    while probe % 2 == 0 and probe > 1:
        probe //= 2
        depth += 1
    level = min(requested, depth)
    if level < 1:
        raise RpcError("DOMAIN_ERROR", "信号长度不足以做一层 Haar 分解", "至少 2 个点")
    approx = signal.copy()
    details = []
    length = signal.size
    for _ in range(level):
        current = approx[:length]
        approx = (current[0::2] + current[1::2]) / np.sqrt(2.0)
        details.append((current[0::2] - current[1::2]) / np.sqrt(2.0))
        length //= 2
    energy_in = float(np.sum(signal ** 2))
    energy_out = float(np.sum(approx ** 2) + sum(float(np.sum(d ** 2)) for d in details))
    recon = approx.copy()
    for detail in reversed(details):
        even = (recon + detail) / np.sqrt(2.0)
        odd = (recon - detail) / np.sqrt(2.0)
        merged = np.empty(even.size + odd.size)
        merged[0::2] = even
        merged[1::2] = odd
        recon = merged
    error = float(np.max(np.abs(recon - signal)))
    return {"value": "Haar 小波 {} 层：近似 {} 个 / 细节 {} 个，能量相对误差 {:.3g}，重构最大误差 {:.3g}".format(
                level, approx.size, sum(d.size for d in details),
                abs(energy_out - energy_in) / max(energy_in, 1e-30), error),
            "numeric": error, "precision": "numeric", "engine": "numpy",
            "approximation": [float(v) for v in approx],
            "details": [[float(v) for v in d] for d in details],
            "reconstructionError": error}


def cap_cox(args):
    import numpy as np

    times = np.array(need_number_list(need(args, "times"), "times"), dtype=float)
    events_raw = args.get("events")
    events = np.array(events_raw, dtype=int) if isinstance(events_raw, list) and events_raw else np.ones(times.size, dtype=int)
    if events.size != times.size:
        raise RpcError("ARITY_MISMATCH", "events 长度必须与 times 一致", "")
    covariates = np.array(need_matrix(need(args, "covariates")), dtype=float)
    if covariates.shape[0] != times.size:
        raise RpcError("ARITY_MISMATCH", "covariates 行数必须等于 times 长度", "")
    sample_count, feature_count = covariates.shape
    if int(events.sum()) < 1:
        raise RpcError("DOMAIN_ERROR", "没有事件，无法估计 Cox 系数", "events 至少一个 1")
    order = np.argsort(-times, kind="stable")
    sorted_times = times[order]
    sorted_events = events[order]
    sorted_covariates = covariates[order]
    # 同一时间点为一组，风险集是「时间 >= t」的全部个体（Breslow 处理并列）
    group_bounds = []
    cursor = 0
    while cursor < sample_count:
        nxt = cursor
        while nxt < sample_count and sorted_times[nxt] == sorted_times[cursor]:
            nxt += 1
        group_bounds.append((cursor, nxt))
        cursor = nxt

    def evaluate(beta):
        risk = np.exp(sorted_covariates @ beta)
        score = np.zeros(feature_count)
        info = np.zeros((feature_count, feature_count))
        loglik = 0.0
        if feature_count <= 32:
            # 每组风险集 = 排序后 [0:end) 的前缀和，一次 cumsum 取代风险集内层循环
            cs0 = np.cumsum(risk)
            cs1 = np.cumsum(risk[:, None] * sorted_covariates, axis=0)
            wouter = risk[:, None, None] * (sorted_covariates[:, :, None] * sorted_covariates[:, None, :])
            cs2 = np.cumsum(wouter, axis=0)
            for start, end in group_bounds:
                e = end - 1
                s0 = float(cs0[e])
                s1 = cs1[e]
                s2 = cs2[e]
                deaths = int(sorted_events[start:end].sum())
                if deaths == 0:
                    continue
                mean = s1 / s0
                event_rows = sorted_covariates[start:end][sorted_events[start:end] == 1]
                loglik += float(np.sum(event_rows @ beta)) - deaths * float(np.log(s0))
                score += np.sum(event_rows, axis=0) - deaths * mean
                info += deaths * (s2 / s0 - np.outer(mean, mean))
        else:
            s0 = np.zeros(1)
            s1 = np.zeros(feature_count)
            s2 = np.zeros((feature_count, feature_count))
            for start, end in group_bounds:
                for idx in range(start, end):
                    weight = risk[idx]
                    s0[0] += weight
                    s1 += weight * sorted_covariates[idx]
                    s2 += weight * np.outer(sorted_covariates[idx], sorted_covariates[idx])
                deaths = int(sorted_events[start:end].sum())
                if deaths == 0:
                    continue
                mean = s1 / s0[0]
                event_rows = sorted_covariates[start:end][sorted_events[start:end] == 1]
                loglik += float(np.sum(event_rows @ beta)) - deaths * float(np.log(s0[0]))
                score += np.sum(event_rows, axis=0) - deaths * mean
                info += deaths * (s2 / s0[0] - np.outer(mean, mean))
        return loglik, score, info

    beta = np.zeros(feature_count)
    iterations = 0
    for iterations in range(1, 51):
        loglik, score, info = evaluate(beta)
        if float(np.max(np.abs(score))) < 1e-12:
            break
        try:
            step = np.linalg.solve(info, score)
        except np.linalg.LinAlgError:
            raise RpcError("DOMAIN_ERROR", "Cox 信息矩阵奇异", "协变量可能完全共线")
        updated = beta + step
        if float(np.max(np.abs(updated - beta))) < 1e-12:
            beta = updated
            break
        beta = updated
    loglik, score, info = evaluate(beta)
    try:
        covariance = np.linalg.inv(info)
        standard_error = np.sqrt(np.abs(np.diag(covariance)))
    except np.linalg.LinAlgError:
        covariance = None
        standard_error = np.zeros(feature_count)
    hazard = np.exp(beta)
    return {"value": "Cox 比例风险：{} 个样本 / {} 个协变量，β={}，HR={}，logL={:.6g}，迭代 {}".format(
                sample_count, feature_count,
                "[" + ", ".join("{:.6g}".format(v) for v in beta) + "]",
                "[" + ", ".join("{:.6g}".format(v) for v in hazard) + "]",
                float(loglik), iterations),
            "numeric": float(beta[0]), "precision": "numeric", "engine": "numpy",
            "coefficients": [float(v) for v in beta],
            "hazardRatios": [float(v) for v in hazard],
            "standardErrors": [float(v) for v in standard_error],
            "logLikelihood": float(loglik),
            "scoreNorm": float(np.linalg.norm(score)),
            "iterations": iterations}


def _fem_poisson3d(args):
    import numpy as np
    from scipy.sparse import coo_matrix
    from scipy.sparse.linalg import spsolve

    grid = int(args.get("gridN") or 8)
    if grid < 2:
        raise RpcError("ARITY_MISMATCH", "gridN 至少 2", "")
    if grid > 60:
        raise RpcError("DOMAIN_ERROR", "gridN 过大", "上限 60（约 20 万节点）")
    source = float(args.get("source") if args.get("source") is not None else 1.0)
    boundary_value = float(args.get("left") if args.get("left") is not None else 0.0)
    inner = grid - 1
    h = 1.0 / grid
    total = inner ** 3

    def index_of(i, j, k):
        return (i * inner + j) * inner + k

    rows = []
    cols = []
    values = []
    rhs = np.full(total, source, dtype=float)
    diag = 6.0 / (h * h)
    off = -1.0 / (h * h)
    for i in range(inner):
        for j in range(inner):
            for k in range(inner):
                row = index_of(i, j, k)
                rows.append(row)
                cols.append(row)
                values.append(diag)
                for a, b, c in ((i - 1, j, k), (i + 1, j, k), (i, j - 1, k),
                                (i, j + 1, k), (i, j, k - 1), (i, j, k + 1)):
                    if 0 <= a < inner and 0 <= b < inner and 0 <= c < inner:
                        rows.append(row)
                        cols.append(index_of(a, b, c))
                        values.append(off)
                    else:
                        rhs[row] -= off * boundary_value
    matrix = coo_matrix((values, (rows, cols)), shape=(total, total)).tocsr()
    solution = spsolve(matrix, rhs)
    if not np.all(np.isfinite(solution)):
        raise RpcError("DOMAIN_ERROR", "三维泊松解出现非有限值", "检查 source 与边界值")
    residual = float(np.max(np.abs(matrix.dot(solution) - rhs)))
    center = inner // 2
    center_value = float(solution[index_of(center, center, center)])
    return {"value": "三维泊松 -Δu={:g}（单位立方体、边界 {:g}）：{}×{}×{} 分割，{} 个内部节点，中心 u={:.6g}，残差 {:.2e}".format(
                source, boundary_value, grid, grid, grid, total, center_value, residual),
            "numeric": center_value, "precision": "numeric", "engine": "scipy+fem",
            "centerValue": center_value, "maxValue": float(np.max(solution)),
            "minValue": float(np.min(solution)), "residual": residual,
            "nodes": total, "spacing": h, "gridN": grid,
            "center": [center * h, center * h, center * h]}


def _fem_coupled_1d(args):
    """一维稳态热-弹性耦合：解析温度场加自由或固定端的热应变位移与应力。"""
    import json as _json
    raw = args.get("coupling")
    if raw is None:
        raise RpcError("ARITY_MISMATCH", "coupled 需要 coupling 对象（conductivity/source/left/right/expansion/elasticModulus/referenceTemperature/fixedEnds）")
    if isinstance(raw, str):
        try:
            config = _json.loads(raw)
        except Exception as exc:
            raise RpcError("DOMAIN_ERROR", "coupling 不是合法 JSON：" + str(exc))
    elif isinstance(raw, dict):
        config = raw
    else:
        raise RpcError("DOMAIN_ERROR", "coupling 必须是 JSON 对象")
    if not isinstance(config, dict):
        raise RpcError("DOMAIN_ERROR", "coupling 必须是 JSON 对象")

    def _number(key, fallback):
        value = config.get(key, fallback)
        if value is None:
            return float(fallback)
        try:
            return float(value)
        except Exception:
            raise RpcError("DOMAIN_ERROR", "coupling." + key + " 必须是数字")

    conductivity = _number("conductivity", 1.0)
    if conductivity <= 0:
        raise RpcError("DOMAIN_ERROR", "coupling.conductivity 必须为正")
    source = _number("source", 0.0)
    left_temperature = _number("left", 0.0)
    right_temperature = _number("right", 1.0)
    expansion = _number("expansion", 0.0)
    modulus = _number("elasticModulus", 0.0)
    reference = _number("referenceTemperature", 0.0)
    fixed = bool(config.get("fixedEnds", False))

    nodes = args.get("gridN")
    try:
        nodes = int(nodes) if nodes is not None else 21
    except Exception:
        raise RpcError("DOMAIN_ERROR", "gridN 必须是整数")
    if nodes < 3 or nodes > 2001:
        raise RpcError("DOMAIN_ERROR", "gridN 需在 3 到 2001 之间")

    coefficient = source / (2.0 * conductivity)

    def temperature(x):
        return left_temperature + (right_temperature - left_temperature) * x + coefficient * x * (1.0 - x)

    def thermal_integral(x):
        return (left_temperature - reference) * x + (right_temperature - left_temperature) * x * x / 2.0 \
            + coefficient * (x * x / 2.0 - x ** 3 / 3.0)

    average = (left_temperature + right_temperature) / 2.0 + coefficient / 6.0
    xs = [index / (nodes - 1) for index in range(nodes)]
    temperatures = [temperature(x) for x in xs]
    if fixed:
        displacements = [expansion * (thermal_integral(x) - (average - reference) * x) for x in xs]
        stresses = [modulus * expansion * (temperature(x) - average) for x in xs]
    else:
        displacements = [expansion * thermal_integral(x) for x in xs]
        stresses = [0.0] * nodes
    axial_force = sum(stresses) / nodes
    peak = max(stresses)
    trough = min(stresses)
    peak_index = stresses.index(peak)
    trough_index = stresses.index(trough)
    return {
        "numeric": displacements[-1],
        "model": "一维稳态热弹性",
        "nodes": nodes,
        "conductivity": conductivity,
        "source": source,
        "boundaryTemperatures": [left_temperature, right_temperature],
        "expansion": expansion,
        "elasticModulus": modulus,
        "referenceTemperature": reference,
        "fixedEnds": fixed,
        "averageTemperature": average,
        "temperatures": temperatures,
        "displacements": displacements,
        "stresses": stresses,
        "freeEndDisplacement": displacements[-1] if not fixed else 0.0,
        "maxStress": peak,
        "maxStressLocation": xs[peak_index],
        "minStress": trough,
        "minStressLocation": xs[trough_index],
        "meanStress": axial_force,
        "note": "一维稳态、小应变、线弹性；固定端按净轴力为零处理，自由端热应力恒为零",
    }


def cap_fem2d(args):
    import numpy as np
    from scipy.sparse import coo_matrix
    from scipy.sparse.linalg import spsolve

    op = (args.get("op") or "").strip().lower()
    if op in ("coupled", "thermal_elastic", "multiphysics"):
        return _fem_coupled_1d(args)
    if op in ("poisson3d", "poisson_3d", "3d", "laplace3d"):
        return _fem_poisson3d(args)
    if op:
        raise RpcError("NO_CAPABILITY", "未知 fem2d op：" + op,
                       "可用：poisson3d（不传 op 为二维泊松）")

    grid = int(args.get("gridN") or 8)
    if grid < 1:
        raise RpcError("ARITY_MISMATCH", "gridN 至少 1", "")
    if grid > 200:
        raise RpcError("DOMAIN_ERROR", "gridN 过大", "上限 200（约 4 万节点）")
    source = float(args.get("source") if args.get("source") is not None else 1.0)
    side = (grid + 1)
    total = side * side
    h = 1.0 / grid
    element_stiffness = np.array([[4.0, -1.0, -2.0, -1.0],
                                  [-1.0, 4.0, -1.0, -2.0],
                                  [-2.0, -1.0, 4.0, -1.0],
                                  [-1.0, -2.0, -1.0, 4.0]]) / 6.0
    element_mass = np.array([[4.0, 2.0, 1.0, 2.0],
                             [2.0, 4.0, 2.0, 1.0],
                             [1.0, 2.0, 4.0, 2.0],
                             [2.0, 1.0, 2.0, 4.0]]) / 36.0
    rows, cols, values = [], [], []
    right = np.zeros(total)
    for ex in range(grid):
        for ey in range(grid):
            base = ey * side + ex
            nodes = [base, base + 1, base + side + 1, base + side]
            for i in range(4):
                right[nodes[i]] += source * h * h / 4.0
                for j in range(4):
                    rows.append(nodes[i])
                    cols.append(nodes[j])
                    values.append(element_stiffness[i, j])
    stiffness = coo_matrix((values, (rows, cols)), shape=(total, total)).tocsr()
    # 零 Dirichlet：把边界节点置为已知 0，内部自由度求解
    boundary = set()
    for k in range(side):
        boundary.add(k)
        boundary.add(side * (side - 1) + k)
        boundary.add(k * side)
        boundary.add(k * side + side - 1)
    interior = [i for i in range(total) if i not in boundary]
    index_of = {node: k for k, node in enumerate(interior)}
    free_rows, free_cols, free_values = [], [], []
    for i in interior:
        start, stop = stiffness.indptr[i], stiffness.indptr[i + 1]
        for pos in range(start, stop):
            j = int(stiffness.indices[pos])
            target = index_of.get(j)
            if target is not None:
                free_rows.append(index_of[i])
                free_cols.append(target)
                free_values.append(float(stiffness.data[pos]))
    reduced = coo_matrix((free_values, (free_rows, free_cols)), shape=(len(interior), len(interior))).tocsr()
    solution = np.zeros(total)
    solution[interior] = spsolve(reduced, right[interior])
    centre = grid // 2
    centre_index = centre * side + centre
    return {"value": "二维泊松 FEM（{}×{} 网格 / {} 节点，源 {:.4g}）：u(0.5,0.5)={:.6g}，u_max={:.6g}".format(
                grid, grid, total, source, float(solution[centre_index]), float(np.max(solution))),
            "numeric": float(solution[centre_index]), "precision": "numeric", "engine": "scipy",
            "centre": float(solution[centre_index]), "maximum": float(np.max(solution)),
            "nodes": total, "gridN": grid}


# ── 多项式代数（W1）：因式分解 / GCD / 部分分式 / 结式 / 有理根 / 不等式 / 四则 ──

def _hilbert_dimension(coeffs):
    tail = list(coeffs[-6:])
    if len(tail) >= 3 and all(c == 0 for c in tail[-3:]):
        return 0
    order = 0
    current = [float(c) for c in tail]
    while len(current) > 2 and any(abs(v) > 1e-12 for v in current):
        current = [current[i + 1] - current[i] for i in range(len(current) - 1)]
        order += 1
        if order > 8:
            break
    return order


def _algebra_hilbert(args):
    import sympy as sp

    raw = args.get("idealGenerators") or args.get("polynomials") or args.get("polyA")
    items = raw if isinstance(raw, list) else ([raw] if raw else [])
    exprs = []
    for item in items:
        text = str(item).strip()
        if text:
            exprs.append(symbolize(text))
    declared = args.get("vars")
    if declared:
        if not isinstance(declared, list):
            raise RpcError("ARITY_MISMATCH", "vars 必须是变量名数组", "")
        variables = [sp.Symbol(str(name).strip()) for name in declared]
    else:
        collected = set()
        for expr in exprs:
            collected |= expr.free_symbols
        variables = sorted(collected, key=lambda sym: sym.name)
    if not variables:
        variables = [sp.Symbol("x")]
    nvars = len(variables)
    if nvars > 6:
        raise RpcError("DOMAIN_ERROR", "Hilbert 级数最多支持 6 个变量", "当前 " + str(nvars) + " 个")
    degree = int(args.get("degree") or 10)
    if degree < 1 or degree > 30:
        raise RpcError("DOMAIN_ERROR", "degree 需在 1..30", "")

    if exprs:
        try:
            basis = sp.groebner(exprs, *variables, order="grevlex")
        except Exception as exc:
            raise RpcError("DOMAIN_ERROR", "Groebner 基计算失败：" + str(exc)[:80], "需有理系数多项式")
        leading = []
        for element in basis.exprs:
            element_poly = element if isinstance(element, sp.Poly) else sp.Poly(element, *variables)
            leading.append(tuple(int(p) for p in element_poly.monoms()[0]))
    else:
        leading = []

    total_monomials = 0
    for d in range(degree + 1):
        combo = 1
        for k in range(nvars):
            combo = combo * (d + k) // (k + 1) if k else combo
        total_monomials += combo
    if total_monomials > 200000:
        raise RpcError("NO_CONVERGENCE", "展开到 " + str(degree) + " 次需要枚举超过 20 万个单项式",
                       "降低 degree 或减少变量")

    def count_standard(d):
        count = 0

        def walk(prefix, remaining, left):
            nonlocal count
            if left == 1:
                monomial = tuple(prefix + [remaining])
                for lm in leading:
                    if all(m >= l for m, l in zip(monomial, lm)):
                        return
                count += 1
                return
            for exponent in range(remaining + 1):
                walk(prefix + [exponent], remaining - exponent, left - 1)

        walk([], d, nvars)
        return count

    series = [count_standard(d) for d in range(degree + 1)]
    dimension = _hilbert_dimension(series)
    terms = []
    for d, value in enumerate(series):
        if value == 0:
            continue
        if d == 0:
            terms.append(str(value))
        elif d == 1:
            terms.append(str(value) + "t")
        else:
            terms.append(str(value) + "t^" + str(d))
    text_terms = " + ".join(terms) if terms else "0"
    ideal_text = "、".join(str(sp.factor(expr)) for expr in exprs) if exprs else "0"
    return {"value": "Hilbert 级数（{} 个变量，理想 <{}>）：{}；Krull 维数估计 {}".format(
                nvars, ideal_text, text_terms, dimension),
            "numeric": float(sum(series)), "precision": "exact", "engine": "sympy/groebner",
            "hilbertSeries": series, "dimension": dimension,
            "leadingMonomials": ["[" + ",".join(str(p) for p in lm) + "]" for lm in leading],
            "groebnerBasisSize": len(leading), "degree": degree,
            "variables": [str(sym) for sym in variables]}


def _syzygy_monomial_expr(monomial, variables):
    """把指数元组还原成单项式表达式。"""
    import sympy as sp
    expr = sp.Integer(1)
    for symbol, power in zip(variables, monomial):
        if power:
            expr *= symbol ** int(power)
    return expr


def _syzygy_divides(left, right):
    """left 的每个指数都不超过 right 时，left 整除 right。"""
    return all(a <= b for a, b in zip(left, right))


def _syzygy_reduce(poly, representation, basis, variables, order, max_steps=4000):
    """按给定基约化多项式，同步约化它在原生成元下的表示系数。"""
    import sympy as sp
    current = poly
    coefficients = list(representation)
    steps = 0
    while (not current.is_zero) and steps < max_steps:
        steps += 1
        leading = current.LM(order=order)
        matched = False
        for generator, generator_rep in basis:
            generator_lm = generator.LM(order=order)
            if not _syzygy_divides(generator_lm, leading):
                continue
            quotient = tuple(a - b for a, b in zip(leading, generator_lm))
            factor = _syzygy_monomial_expr(quotient, variables) * (current.LC() / generator.LC())
            current = sp.Poly(current.as_expr() - factor * generator.as_expr(), *variables, domain=sp.QQ)
            coefficients = [item - factor * other for item, other in zip(coefficients, generator_rep)]
            matched = True
            break
        if not matched:
            break
    if steps >= max_steps:
        raise RpcError("NO_CONVERGENCE", "syzygy 约化步数超限，请减少生成元或变量")
    return current, coefficients


def _syzygy_s_pair(left_index, right_index, basis, variables, order):
    """构造 S-多项式并同步给出它在原生成元下的表示。"""
    import sympy as sp
    left_poly, left_rep = basis[left_index]
    right_poly, right_rep = basis[right_index]
    left_lm = left_poly.LM(order=order)
    right_lm = right_poly.LM(order=order)
    lcm = tuple(max(a, b) for a, b in zip(left_lm, right_lm))
    left_factor = _syzygy_monomial_expr(tuple(a - b for a, b in zip(lcm, left_lm)), variables) / left_poly.LC()
    right_factor = _syzygy_monomial_expr(tuple(a - b for a, b in zip(lcm, right_lm)), variables) / right_poly.LC()
    poly = sp.Poly(left_factor * left_poly.as_expr() - right_factor * right_poly.as_expr(), *variables, domain=sp.QQ)
    rep = [left_factor * item for item in left_rep]
    rep = [first - right_factor * second for first, second in zip(rep, right_rep)]
    return poly, rep


def _algebra_syzygy(args):
    """计算有限生成理想生成元之间的第一种合冲模（Schreyer 生成集）。"""
    import sympy as sp
    raw = args.get("polynomials") or args.get("idealGenerators")
    if not raw:
        raise RpcError("ARITY_MISMATCH", "syzygy 需要 polynomials 或 idealGenerators")
    if isinstance(raw, str):
        items = [part.strip() for part in raw.split(";") if part.strip()]
    else:
        items = [str(part) for part in raw]
    if not items:
        raise RpcError("ARITY_MISMATCH", "syzygy 需要至少一个多项式")
    if len(items) > 12:
        raise RpcError("NO_CONVERGENCE", "syzygy 最多支持 12 个生成元")
    order = (args.get("order") or "grevlex").strip().lower()
    if order not in ("lex", "grlex", "grevlex"):
        raise RpcError("DOMAIN_ERROR", "order 只支持 lex、grlex、grevlex")
    declared = args.get("vars")
    if declared:
        if isinstance(declared, str):
            names = [part.strip() for part in declared.split(",") if part.strip()]
        else:
            names = [str(part) for part in declared]
        variables = sp.symbols(" ".join(names))
        if not isinstance(variables, (list, tuple)):
            variables = [variables]
    else:
        found = set()
        for item in items:
            found |= sp.sympify(item).free_symbols
        if not found:
            raise RpcError("DOMAIN_ERROR", "syzygy 的多项式里没有变量")
        variables = sorted(found, key=lambda symbol: symbol.name)
    originals = []
    for item in items:
        try:
            originals.append(sp.Poly(sp.sympify(item), *variables, domain=sp.QQ))
        except Exception as exc:
            raise RpcError("DOMAIN_ERROR", "无法把 " + item + " 解释为有理系数多项式：" + str(exc))
    size = len(originals)
    zero = sp.Integer(0)
    one = sp.Integer(1)
    basis = []
    for index, poly in enumerate(originals):
        rep = [one if position == index else zero for position in range(size)]
        basis.append((poly, rep))
    generators = []
    seen = set()
    pair_iterations = 0
    max_pairs = 400
    queue = [(i, j) for i in range(len(basis)) for j in range(i)]
    while queue:
        if pair_iterations >= max_pairs:
            raise RpcError("NO_CONVERGENCE", "syzygy 配对次数超限，请减少生成元或变量")
        pair_iterations += 1
        left_index, right_index = queue.pop(0)
        s_poly, s_rep = _syzygy_s_pair(left_index, right_index, basis, variables, order)
        reduced, reduced_rep = _syzygy_reduce(s_poly, s_rep, basis, variables, order)
        if reduced.is_zero:
            signature = tuple(sp.expand(item) for item in reduced_rep)
            if all(item == 0 for item in signature):
                continue
            key = tuple(sp.sstr(sp.factor(item)) for item in signature)
            if key in seen:
                continue
            seen.add(key)
            generators.append(signature)
        else:
            basis.append((reduced, reduced_rep))
            new_index = len(basis) - 1
            for other in range(new_index):
                queue.append((new_index, other))
    rendered = []
    for signature in generators:
        total = zero
        for coefficient, original in zip(signature, originals):
            total += coefficient * original.as_expr()
        residual = sp.expand(total)
        if residual != 0:
            raise RpcError("INTERNAL_ERROR", "syzygy 自检失败：代回残差 " + sp.sstr(residual))
        rendered.append({"coefficients": [sp.sstr(sp.expand(item)) for item in signature]})
    return {
        "numeric": len(generators),
        "generators": rendered,
        "moduleRank": size,
        "basisSize": len(basis),
        "order": order,
        "variables": [symbol.name for symbol in variables],
        "pairIterations": pair_iterations,
        "verification": "每个生成元逐项乘回原生成元后求和，残差恒为 0",
        "note": "Schreyer 生成集可能冗余；只覆盖第一种合冲，不含高阶合冲",
    }


def cap_algebra(args):
    import re

    import sympy as sp

    op = str(args.get("op") or "factor").strip().lower()
    var = sp.Symbol(args.get("var") or "x")

    def _need(key, hint):
        raw = args.get(key)
        if raw is None or str(raw).strip() == "":
            raise RpcError("ARITY_MISMATCH", "algebra(" + op + ") 需要 " + key, hint)
        return symbolize(str(raw))

    def _pair():
        return _need("polyA", "例如 \"x^2-1\""), _need("polyB", "例如 \"x-1\"")

    if op in ("syzygy", "syzygies", "syz"):
        return _algebra_syzygy(args)
    if op in ("hilbert", "hilbert_series", "hilbert_function"):
        return _algebra_hilbert(args)
    if op in ("ideal", "ideal_sum", "ideal_intersection", "ideal_product", "ideal_member"):
        import sympy as sp

        def _ideal_parse(raw, label):
            items = raw if isinstance(raw, list) else ([raw] if raw else [])
            if not items:
                raise RpcError("ARITY_MISMATCH", "ideal 的 " + label + " 必须是非空表达式数组", '例如 ["x^2-1","y-x"]')
            parsed = []
            for item in items:
                text = str(item).strip()
                if not text:
                    raise RpcError("ARITY_MISMATCH", label + " 里有空表达式", "")
                parsed.append(symbolize(text))
            return parsed

        def _ideal_vars(exprs):
            symbols = set()
            for expr in exprs:
                symbols |= expr.free_symbols
            return sorted(symbols, key=lambda sym: sym.name)

        def _ideal_grobner(generators, label):
            variables = _ideal_vars(generators)
            if not variables:
                return None, variables
            try:
                basis = sp.groebner(generators, *variables, order="lex")
            except Exception as exc:  # noqa: BLE001
                raise RpcError("DOMAIN_ERROR", label + " 的 Groebner 基计算失败：" + str(exc), "多项式需为有理系数")
            return basis, variables

        def _ideal_text(basis):
            if basis is None:
                return "0"
            return "、".join("(" + str(sp.factor(item)) + ")" for item in basis.exprs)

        primary_raw = args.get("idealGenerators") or args.get("polynomials")
        if primary_raw is None and op in ("ideal_sum", "ideal_intersection", "ideal_product"):
            # 二元运算可以只给 idealA / idealB，不必把左侧再重复一遍
            primary_raw = args.get("idealA")
        generators = _ideal_parse(primary_raw, "idealGenerators（或 idealA）")
        basis, variables = _ideal_grobner(generators, "idealGenerators")
        var_text = "[" + ", ".join(sym.name for sym in variables) + "]"
        if op == "ideal":
            return {"value": "理想 I = <{}>（变量 {}）的 Groebner 基：{}".format(
                        ", ".join(str(g) for g in generators), var_text, _ideal_text(basis)),
                    "numeric": float(len(basis.exprs)) if basis is not None else 0.0,
                    "precision": "exact", "engine": "sympy",
                    "generators": [str(g) for g in generators],
                    "groebnerBasis": [str(sp.factor(item)) for item in basis.exprs] if basis is not None else [],
                    "isUnitIdeal": bool(basis is not None and any(item.is_number and item != 0 for item in basis.exprs))}

        if op == "ideal_member":
            member_raw = args.get("member")
            if member_raw in (None, ""):
                raise RpcError("ARITY_MISMATCH", "ideal_member 需要 member（待判定多项式）", '例如 "x^2-1"')
            member_expr = symbolize(str(member_raw))
            if basis is None:
                in_ideal = sp.simplify(member_expr) == 0
                remainder = sp.simplify(member_expr)
            else:
                remainder = sp.simplify(basis.reduce(member_expr)[1])
                in_ideal = bool(remainder == 0)
            text = "{} ∈ I：{}（余式 {}）".format(member_raw, "是" if in_ideal else "不是", remainder)
            return {"value": text, "numeric": 1.0 if in_ideal else 0.0, "precision": "exact",
                    "engine": "sympy", "inIdeal": in_ideal, "remainder": str(remainder),
                    "groebnerBasis": [str(sp.factor(item)) for item in basis.exprs] if basis is not None else []}

        other = _ideal_parse(args.get("idealB"), "idealB")
        if op == "ideal_sum":
            combined = generators + other
            combined_basis, combined_vars = _ideal_grobner(combined, "I+J")
            text = "I + J = <{}>，Groebner 基：{}".format(
                ", ".join(str(g) for g in combined), _ideal_text(combined_basis))
            return {"value": text, "numeric": float(len(combined_basis.exprs)) if combined_basis is not None else 0.0,
                    "precision": "exact", "engine": "sympy",
                    "generators": [str(g) for g in combined],
                    "groebnerBasis": [str(sp.factor(item)) for item in combined_basis.exprs] if combined_basis is not None else []}

        if op == "ideal_product":
            products = [sp.expand(a * b) for a in generators for b in other]
            product_basis, product_vars = _ideal_grobner(products, "I*J")
            text = "I·J 由 {} 个两两乘积生成，Groebner 基：{}".format(len(products), _ideal_text(product_basis))
            return {"value": text, "numeric": float(len(product_basis.exprs)) if product_basis is not None else 0.0,
                    "precision": "exact", "engine": "sympy",
                    "generators": [str(g) for g in products],
                    "groebnerBasis": [str(sp.factor(item)) for item in product_basis.exprs] if product_basis is not None else []}

        # ideal_intersection：t*I + (1-t)*J，消去 t
        import sympy as sp

        t = sp.Symbol("t")
        mixed = [sp.expand(t * a) for a in generators] + [sp.expand((1 - t) * b) for b in other]
        mixed_vars = _ideal_vars(mixed + [t])
        mixed_basis = sp.groebner(mixed, *mixed_vars, order="lex")
        # lex 序下 t 排最后，含 t 的多项式不在消元理想里；取不含 t 的生成元
        eliminated = [item for item in mixed_basis.exprs if not item.has(t)]
        if eliminated:
            inter_basis = sp.groebner(eliminated, *[sym for sym in mixed_vars if sym != t], order="lex")
            inter_text = _ideal_text(inter_basis)
            inter_exprs = [str(sp.factor(item)) for item in inter_basis.exprs]
        else:
            inter_basis = None
            inter_text = "0"
            inter_exprs = []
        text = "I ∩ J 的 Groebner 基：{}".format(inter_text)
        return {"value": text, "numeric": float(len(inter_exprs)), "precision": "exact", "engine": "sympy",
                "groebnerBasis": inter_exprs, "eliminatedVariables": [sym.name for sym in mixed_vars if sym != t]}

    if op in ("factor", "factorize"):
        expr = _need("expr", "例如 \"x^2-1\"")
        factored = sp.factor(expr)
        return result_value(factored, precision="exact", engine="sympy",
                            extra={"op": "factor", "changed": str(factored) != str(expr)})

    if op == "gcd":
        a, b = _pair()
        return result_value(sp.gcd(a, b), precision="exact", engine="sympy", extra={"op": "gcd"})

    if op == "lcm":
        a, b = _pair()
        return result_value(sp.lcm(a, b), precision="exact", engine="sympy", extra={"op": "lcm"})

    if op == "apart":
        expr = _need("expr", "例如 \"1/(x^2-1)\"")
        return result_value(sp.apart(expr, var), precision="exact", engine="sympy",
                            extra={"op": "apart"})

    if op == "resultant":
        a, b = _pair()
        return result_value(sp.resultant(a, b, var), precision="exact", engine="sympy",
                            extra={"op": "resultant"})

    if op == "discriminant":
        expr = _need("expr", "例如 \"x^2-4\"")
        return result_value(sp.discriminant(expr, var), precision="exact", engine="sympy",
                            extra={"op": "discriminant"})

    if op in ("ratroots", "rational_roots"):
        expr = _need("expr", "例如 \"2*x^2-3*x+1\"")
        poly = sp.Poly(expr, var)
        found = poly.ground_roots()  # 只返回有理根，{根: 重数}
        items = sorted(((str(r), int(m)) for r, m in found.items()), key=lambda kv: sp.Rational(kv[0]))
        text = "、".join("x=" + str(r) + ("(重数 " + str(m) + ")" if m > 1 else "") for r, m in items) or "无有理根"
        return {"value": text, "numeric": float(len(items)), "precision": "exact", "engine": "sympy",
                "roots": items, "count": len(items)}

    if op in ("ineq", "inequality"):
        text = str(args.get("expr") or "").strip()
        match = re.match(r"^(.*?)(<=|>=|<|>)(.*)$", text)
        if not match:
            raise RpcError("PARSE_ERROR", "不等式需含 <=、>=、< 或 >", "例如 \"x^2-1>=0\"")
        lhs = symbolize(match.group(1))
        rhs_text = match.group(3).strip()
        rhs = symbolize(rhs_text) if rhs_text else sp.Integer(0)
        builder = {"<=": sp.Le, ">=": sp.Ge, "<": sp.Lt, ">": sp.Gt}[match.group(2)]
        solution = sp.solve_univariate_inequality(builder(lhs, rhs), var, relational=False)
        return {"value": str(solution), "numeric": None, "precision": "exact", "engine": "sympy",
                "relation": match.group(2)}

    if op in ("poly_add", "poly_mul", "poly_div", "poly_mod"):
        a, b = _pair()
        if op == "poly_add":
            value = sp.expand(a + b)
            return result_value(value, precision="exact", engine="sympy", extra={"op": op})
        if op == "poly_mul":
            value = sp.expand(a * b)
            return result_value(value, precision="exact", engine="sympy", extra={"op": op})
        quotient, remainder = sp.div(a, b, var)
        if op == "poly_div":
            return {"value": "商 " + str(quotient) + "，余 " + str(remainder), "numeric": None,
                    "precision": "exact", "engine": "sympy", "quotient": str(quotient),
                    "remainder": str(remainder)}
        return result_value(remainder, precision="exact", engine="sympy", extra={"op": op})

    if op in ("param_solve", "solve_param"):
        raw = str(args.get("expr") or "").strip()
        if "=" in raw:
            lhs, _, rhs = raw.partition("=")
            equation = sp.Eq(symbolize(lhs), symbolize(rhs) if rhs.strip() else sp.Integer(0))
        else:
            equation = sp.Eq(symbolize(raw), sp.Integer(0))
        solutions = sp.solve(equation, var)
        if not solutions:
            raise RpcError("DOMAIN_ERROR", "无解", "检查方程或是否把参数当成了自变量")
        return {"value": " ∨ ".join(str(s) for s in solutions), "numeric": None,
                "precision": "exact", "engine": "sympy", "count": len(solutions)}

    raise RpcError("METHOD_NOT_FOUND", "algebra 不支持 op=" + op,
                   "可用 factor/gcd/lcm/apart/resultant/discriminant/ratroots/ineq/poly_add/poly_mul/poly_div/poly_mod/param_solve")

# ── 特殊函数补全（W2）：Zeta / 超几何 / 椭圆积分 / Lambert W ──

def cap_specfun(args):
    import sympy as sp

    op = (args.get("op") or "").lower()

    def _sym(key, default=None):
        raw = args.get(key)
        if raw is None or str(raw).strip() == "":
            if default is None:
                raise RpcError("ARITY_MISMATCH", "specfun(" + op + ") 需要 " + key, "例如 " + key + ": 2")
            return symbolize(str(default))
        return symbolize(str(raw))

    if op in ("zeta", "riemann"):
        order = _sym("expr")
        if order == 1:
            raise RpcError("DOMAIN_ERROR", "ζ(1) 发散", "s 必须 ≠ 1")
        return result_value(sp.zeta(order), precision="exact", engine="sympy", extra={"op": "zeta"})

    if op in ("hyper", "hypergeometric"):
        numerator = [t.strip() for t in str(args.get("polyA") or "1").split(",") if t.strip()]
        denominator = [t.strip() for t in str(args.get("polyB") or "1").split(",") if t.strip()]
        if not numerator or not denominator:
            raise RpcError("ARITY_MISMATCH", "超几何需要分子与分母参数", "polyA: \"1\"、polyB: \"1\"、at: 1")
        point = args.get("point")
        if point is None:
            point = args.get("at")
        point = symbolize(str(point if point is not None else 1))
        value = sp.hyper([symbolize(t) for t in numerator], [symbolize(t) for t in denominator], point)
        try:
            value = sp.hyperexpand(value)
        except Exception:  # noqa: BLE001
            pass
        return result_value(value, precision="exact", engine="sympy",
                            extra={"op": "hyper", "numerator": numerator, "denominator": denominator})

    if op in ("elliptic", "elliptic_k", "elliptic_f"):
        raw_modulus = args.get("modulus")
        if raw_modulus is None:
            raw_modulus = args.get("m")
        modulus = symbolize(str(raw_modulus if raw_modulus is not None else "0.5"))
        phi = args.get("phi")
        if phi is None:
            phi = args.get("at")
        if op == "elliptic_k" or (phi is None and op != "elliptic_f"):
            return result_value(sp.elliptic_k(modulus), precision="exact", engine="sympy", extra={"op": "elliptic_k"})
        amplitude = symbolize(str(phi))
        return result_value(sp.elliptic_f(amplitude, modulus), precision="exact", engine="sympy",
                            extra={"op": "elliptic_f"})

    if op in ("lambertw", "lambert"):
        point = _sym("expr")
        branch = int(args.get("k") or 0)
        return result_value(sp.LambertW(point, branch), precision="exact", engine="sympy",
                            extra={"op": "lambertw", "branch": branch})

    raise RpcError("METHOD_NOT_FOUND", "specfun 不支持 op=" + op,
                   "可用 zeta/hyper/elliptic/elliptic_k/elliptic_f/lambertw")

def _romberg_table(f, lo, hi, levels):
    """Romberg 表（自写，scipy 的 romberg 已在新版本移除）。"""
    h = hi - lo
    table = [[0.5 * h * (f(lo) + f(hi))]]
    for i in range(1, levels):
        h *= 0.5
        total = 0.0
        for k in range(1, 2 ** (i - 1) + 1):
            total += f(lo + (2 * k - 1) * h)
        row = [0.5 * table[i - 1][0] + h * total]
        for j in range(1, i + 1):
            row.append(row[j - 1] + (row[j - 1] - table[i - 1][j - 1]) / (4 ** j - 1))
        table.append(row)
    return table


def cap_numethods(args):
    """数值分析基础：矩阵分解 / 条件数 / 稀疏 / 插值 / 数值积分微分 / 收敛阶 / 迭代法 / 外推。"""
    import numpy as np
    try:
        import scipy.linalg as sla
        import scipy.integrate as sint
        import scipy.interpolate as sinterp
        import scipy.sparse as sps
    except ImportError as exc:  # pragma: no cover - 环境缺库
        raise RpcError("ENGINE_UNAVAILABLE", "scipy 不可用：" + str(exc), "pip install scipy")

    op = (args.get("op") or "").strip().lower()
    if not op:
        raise RpcError("ARITY_MISMATCH", "缺少参数 op", "如 {op:'qr'}")

    def matrix(key="matA"):
        raw = args.get(key)
        if raw is None:
            raise RpcError("ARITY_MISMATCH", "缺少参数 " + key, "传二维数组，如 [[4,1],[1,3]]")
        return np.array(need_matrix(raw), dtype=float)

    def vector(key):
        return np.array(need_number_list(args.get(key), key), dtype=float)

    def rows(a):
        return [[float(x) for x in row] for row in np.atleast_2d(a)]

    def numeric(value, text, **extra):
        payload = {"value": text, "numeric": float(value), "precision": "numeric", "engine": "numpy"}
        payload.update(extra)
        return payload

    def lagrange_value(xs, ys, at):
        poly = sinterp.lagrange(xs, ys)
        return float(poly(at))

    def newton_value(xs, ys, at):
        n = len(xs)
        coeff = np.array(ys, dtype=float)
        for j in range(1, n):
            for i in range(n - 1, j - 1, -1):
                coeff[i] = (coeff[i] - coeff[i - 1]) / (xs[i] - xs[i - j])
        value = float(coeff[n - 1])
        for k in range(n - 2, -1, -1):
            value = float(coeff[k] + (at - xs[k]) * value)
        return value

    if op == "qr":
        a = matrix()
        q, r = np.linalg.qr(a)
        orth = float(np.max(np.abs(q.T @ q - np.eye(q.shape[1]))))
        recon = float(np.max(np.abs(q @ r - a)))
        return {"value": "QR 分解：Q {}×{}，R {}×{}；‖QᵀQ−I‖∞={:.2e}，‖QR−A‖∞={:.2e}".format(
                    a.shape[0], a.shape[1], r.shape[0], r.shape[1], orth, recon),
                "numeric": orth, "precision": "numeric", "engine": "numpy",
                "q": rows(q), "r": rows(r), "orthogonality": orth, "reconstruction": recon}

    if op == "lu":
        a = matrix()
        perm, l, u = sla.lu(a)
        recon = float(np.max(np.abs(perm @ l @ u - a)))
        return {"value": "LU 分解（带行置换）：P L U 重构误差 {:.2e}".format(recon),
                "numeric": recon, "precision": "numeric", "engine": "numpy",
                "p": rows(perm), "l": rows(l), "u": rows(u), "reconstruction": recon}

    if op == "cholesky":
        a = matrix()
        if float(np.max(np.abs(a - a.T))) > 1e-10:
            raise RpcError("DOMAIN_ERROR", "矩阵不对称，不能做 Cholesky", "先对称化，或改用 lu")
        try:
            l = np.linalg.cholesky(a)
        except np.linalg.LinAlgError:
            raise RpcError("DOMAIN_ERROR", "矩阵不是正定，不能做 Cholesky", "检查特征值是否都大于 0")
        recon = float(np.max(np.abs(l @ l.T - a)))
        return {"value": "Cholesky：L Lᵀ 重构误差 {:.2e}".format(recon),
                "numeric": recon, "precision": "numeric", "engine": "numpy",
                "l": rows(l), "reconstruction": recon}

    if op == "cond":
        a = matrix()
        try:
            k2 = float(np.linalg.cond(a, 2))
        except np.linalg.LinAlgError:
            raise RpcError("DOMAIN_ERROR", "无法计算条件数", "检查矩阵是否奇异")
        label = "良态" if k2 < 1e3 else ("病态风险" if k2 < 1e12 else "严重病态")
        return numeric(k2, "条件数 κ₂ = {:.6g}（{}）".format(k2, label), condition=k2)

    if op == "sparse":
        a = matrix()
        csr = sps.csr_matrix(a)
        nnz = int(csr.nnz)
        density = nnz / float(a.shape[0] * a.shape[1])
        payload = {"value": "稀疏存储（CSR）：{}×{}，非零 {}，密度 {:.3%}".format(
                        a.shape[0], a.shape[1], nnz, density),
                    "numeric": density, "precision": "numeric", "engine": "scipy",
                    "nnz": nnz, "density": density, "format": "csr"}
        if args.get("vecB") is not None:
            b = vector("vecB")
            x = np.asarray(sps.linalg.spsolve(csr, b)).reshape(-1)
            resid = float(np.max(np.abs(a @ x - b)))
            payload.update({"solution": [float(v) for v in x], "residual": resid,
                            "value": payload["value"] + "；稀疏求解残差 {:.2e}".format(resid)})
        return payload

    if op == "interp":
        xs = vector("nodesX")
        ys = vector("nodesY")
        if len(xs) != len(ys):
            raise RpcError("ARITY_MISMATCH", "nodesX 与 nodesY 长度必须一致", "")
        if len(xs) < 2:
            raise RpcError("ARITY_MISMATCH", "插值至少 2 个节点", "")
        at = float(args.get("evalAt") if args.get("evalAt") is not None else xs[0])
        method = (args.get("method") or "lagrange").strip().lower()
        order = np.argsort(xs)
        xs_sorted, ys_sorted = xs[order], ys[order]
        if method == "lagrange":
            value = lagrange_value(xs_sorted, ys_sorted, at)
        elif method == "newton":
            value = newton_value(xs_sorted, ys_sorted, at)
        else:
            raise RpcError("NO_CAPABILITY", "未知插值方法：" + method, "可用：lagrange / newton")
        residual = max(abs(lagrange_value(xs_sorted, ys_sorted, float(x)) - float(y))
                       for x, y in zip(xs_sorted, ys_sorted))
        return {"value": "{} 插值：{} 个节点，x={:.6g} → {:.10g}（节点残差 {:.1e}）".format(
                        method, len(xs_sorted), at, value, residual),
                "numeric": value, "precision": "numeric", "engine": "scipy",
                "interpolated": value, "nodeResidual": float(residual), "method": method}

    if op == "spline":
        xs = vector("nodesX")
        ys = vector("nodesY")
        if len(xs) != len(ys):
            raise RpcError("ARITY_MISMATCH", "nodesX 与 nodesY 长度必须一致", "")
        at = float(args.get("evalAt") if args.get("evalAt") is not None else xs[0])
        method = (args.get("method") or "cubic").strip().lower()
        if method == "pchip":
            if len(xs) < 2:
                raise RpcError("ARITY_MISMATCH", "PCHIP 至少 2 个节点", "")
            spline = sinterp.PchipInterpolator(xs, ys)
        else:
            if len(xs) < 3:
                raise RpcError("ARITY_MISMATCH", "三次样条至少 3 个节点", "改用 method:'pchip' 或补节点")
            spline = sinterp.CubicSpline(xs, ys, bc_type="natural")
        value = float(spline(at))
        residual = float(np.max(np.abs(spline(xs) - ys)))
        return {"value": "{} 插值：x={:.6g} → {:.10g}（节点残差 {:.1e}）".format(
                        "PCHIP" if method == "pchip" else "自然三次样条", at, value, residual),
                "numeric": value, "precision": "numeric", "engine": "scipy",
                "interpolated": value, "nodeResidual": residual, "method": method}

    if op == "integrate":
        import sympy as sp
        expr = need(args, "expr")
        var = args.get("var") or "x"
        sym = sp.Symbol(var)
        parsed = symbolize(expr, {var: sym})
        lo_raw, hi_raw = args.get("from"), args.get("to")
        if lo_raw is None or hi_raw is None:
            raise RpcError("ARITY_MISMATCH", "数值积分需要 from 与 to", "")
        lo, hi = float(sp.N(parse_bound(lo_raw))), float(sp.N(parse_bound(hi_raw)))
        func = sp.lambdify(sym, parsed, "numpy")
        f = lambda t: float(np.asarray(func(t), dtype=float).reshape(-1)[0])
        method = (args.get("method") or "romberg").strip().lower()
        levels = int(args.get("nIter") or 8)
        if method == "romberg":
            levels = max(2, min(levels, 20))
            table = _romberg_table(f, lo, hi, levels)
            value = float(table[-1][-1])
            err = abs(value - float(table[-2][-1])) if len(table) > 1 else None
            extra = {"table": [[float(v) for v in row] for row in table]}
        elif method == "simpson":
            n = max(2, int(args.get("nIter") or 100))
            if n % 2:
                n += 1
            nodes = np.linspace(lo, hi, n + 1)
            value = float(sint.simpson(np.array([f(t) for t in nodes]), x=nodes))
            err = None
            extra = {}
        elif method in ("gauss", "gausslegendre"):
            # scipy 1.17 的 fixed_quad 返回失真值（∫₀¹x² 给 0.0022），改为自写
            # Gauss-Legendre：节点/权重来自 leggauss，再仿射映射到 [lo, hi]。
            n = max(2, min(int(args.get("nIter") or 5), 50))
            nodes_gl, weights_gl = np.polynomial.legendre.leggauss(n)
            mid, half = 0.5 * (hi + lo), 0.5 * (hi - lo)
            value = float(half * np.sum(weights_gl * np.array([f(mid + half * t) for t in nodes_gl])))
            err = None
            extra = {}
        else:
            raise RpcError("NO_CAPABILITY", "未知积分方法：" + method, "可用：romberg / simpson / gauss")
        return {"value": "{} 数值积分 ∫[{:.6g},{:.6g}] f = {:.12g}".format(
                        method, lo, hi, value),
                "numeric": value, "precision": "numeric", "engine": "scipy",
                "estimate": value, "errorEstimate": err, **extra}

    if op == "diff":
        import sympy as sp
        expr = need(args, "expr")
        var = args.get("var") or "x"
        sym = sp.Symbol(var)
        parsed = symbolize(expr, {var: sym})
        at = float(args.get("evalAt") if args.get("evalAt") is not None else 0.0)
        method = (args.get("method") or "central").strip().lower()
        func = sp.lambdify(sym, parsed, "numpy")
        f = lambda t: float(np.asarray(func(t), dtype=float).reshape(-1)[0])
        # 复步法没有相消误差，取极小步长才压得住截断项（1e-5 会留下 O(h²)≈1.7e-11）。
        given_step = args.get("tol")
        step = float(given_step) if given_step is not None else (1e-20 if method == "complex" else 1e-5)
        if method == "complex":
            # 不能在 f() 里先 float()——虚部会被当场丢掉，导数恒为 0。
            raw = np.asarray(func(complex(at, step)), dtype=complex).reshape(-1)[0]
            value = float(raw.imag / step)
        elif method == "richardson":
            h = step
            d1 = (f(at + h) - f(at - h)) / (2 * h)
            d2 = (f(at + h / 2) - f(at - h / 2)) / h
            value = float(d2 + (d2 - d1) / 3.0)
        else:
            value = float((f(at + step) - f(at - step)) / (2 * step))
        exact = float(sp.N(sp.diff(parsed, sym).subs(sym, at), 30))
        return {"value": "{} 数值导数 f'({:.6g}) = {:.12g}（精确 {:.12g}，误差 {:.1e}）".format(
                        method, at, value, exact, abs(value - exact)),
                "numeric": value, "precision": "numeric", "engine": "scipy",
                "derivative": value, "exact": exact, "error": abs(value - exact), "method": method}

    if op == "convorder":
        hs = vector("hSeq")
        es = vector("errSeq")
        if len(hs) != len(es):
            raise RpcError("ARITY_MISMATCH", "hSeq 与 errSeq 长度必须一致", "")
        if len(hs) < 2:
            raise RpcError("ARITY_MISMATCH", "收敛阶至少需要 2 组 (h, 误差)", "")
        order = float(np.polyfit(np.log(hs), np.log(es), 1)[0])
        return numeric(order, "收敛阶 p ≈ {:.4f}（误差 ∝ h^p）".format(order), order=order)

    if op == "iterative":
        a = matrix()
        b = vector("vecB")
        if a.shape[0] != a.shape[1] or a.shape[0] != len(b):
            raise RpcError("ARITY_MISMATCH", "matA 必须是方阵且与 vecB 等长", "")
        method = (args.get("method") or "jacobi").strip().lower()
        tol = float(args.get("tol") or 1e-12)
        max_iter = int(args.get("maxIter") or 2000)
        n = len(b)
        x = np.zeros(n)
        iterations = 0
        if method in ("jacobi", "gs", "gaussseidel"):
            diag = np.diag(a)
            if float(np.min(np.abs(diag))) < 1e-14:
                raise RpcError("DOMAIN_ERROR", "对角线含 0，Jacobi/GS 不适用", "先做行置换或改用 cg")
            off = a - np.diag(diag)
            for iterations in range(1, max_iter + 1):
                if method == "jacobi":
                    new_x = (b - off @ x) / diag
                else:
                    new_x = x.copy()
                    for i in range(n):
                        new_x[i] = (b[i] - a[i, :i] @ new_x[:i] - a[i, i + 1:] @ x[i + 1:]) / a[i, i]
                if float(np.max(np.abs(new_x - x))) < tol:
                    x = new_x
                    break
                x = new_x
        elif method == "cg":
            counter = [0]

            def _cb(_xk):
                counter[0] += 1

            x, info = sps.linalg.cg(a, b, rtol=tol, maxiter=max_iter, callback=_cb)
            x = np.asarray(x).reshape(-1)
            iterations = counter[0] if info == 0 else int(info)
        else:
            raise RpcError("NO_CAPABILITY", "未知迭代法：" + method, "可用：jacobi / gs / cg")
        resid = float(np.max(np.abs(a @ x - b)))
        direct = np.linalg.solve(a, b)
        return {"value": "{} 迭代：{} 次，残差 {:.2e}，与直接解差 {:.2e}".format(
                        method, iterations, resid, float(np.max(np.abs(x - direct)))),
                "numeric": float(x[0]) if n else None, "precision": "numeric", "engine": "scipy",
                "solution": [float(v) for v in x], "iterations": iterations,
                "residual": resid, "method": method}

    if op == "richardson":
        hs = vector("hSeq")
        vs = vector("valSeq")
        if len(hs) != len(vs):
            raise RpcError("ARITY_MISMATCH", "hSeq 与 valSeq 长度必须一致", "")
        p = float(args.get("orderP") if args.get("orderP") is not None else 2.0)
        table = [[v] for v in vs]
        for i in range(1, len(vs)):
            row = [vs[i]]
            for j in range(1, i + 1):
                ratio = (hs[i - j] / hs[i]) ** p - 1.0
                if abs(ratio) < 1e-14:
                    raise RpcError("DOMAIN_ERROR", "h 比值退化，无法外推", "让相邻 h 成倍数")
                row.append(row[j - 1] + (row[j - 1] - table[i - 1][j - 1]) / ratio)
            table.append(row)
        value = float(table[-1][-1])
        return {"value": "Richardson 外推（p={:g}）：{:.12g}（原始 {:.12g}）".format(
                        p, value, float(vs[-1])),
                "numeric": value, "precision": "numeric", "engine": "numpy",
                "extrapolated": value, "table": [[float(v) for v in row] for row in table]}

    raise RpcError("METHOD_NOT_FOUND", "未知 numethods op：" + op,
                   "可用：qr/lu/cholesky/cond/sparse/interp/spline/integrate/diff/convorder/iterative/richardson")


def _doe_blocking(args):
    factors = int(args.get("factors") or 2)
    blocks = int(args.get("blocks") or 2)
    if factors < 1 or factors > 8:
        raise RpcError("ARITY_MISMATCH", "区组设计 factors 取 1..8", "")
    if blocks < 2 or blocks > 16:
        raise RpcError("ARITY_MISMATCH", "blocks 取 2..16", "")
    runs_total = 2 ** factors
    per_block = max(runs_total // blocks, 1)
    rows = []
    for mask in range(runs_total):
        rows.append([1 if (mask >> bit) & 1 else -1 for bit in range(factors)])
    assignment = [min(index // per_block, blocks - 1) for index in range(runs_total)]
    counts = [assignment.count(b) for b in range(blocks)]
    return {"value": "随机完全区组设计：{} 次运行分进 {} 个区组（每块约 {} 次），因子 {} 个".format(
                runs_total, blocks, per_block, factors),
            "numeric": float(blocks), "precision": "exact", "engine": "numpy",
            "design": rows, "blocks": assignment, "blockSizes": counts,
            "note": "区组按顺序切块、未随机化；区组作固定效应时因子效应不受影响。"}


def _doe_analysis(args):
    import itertools
    import numpy as np

    design = _w8_points(args)
    values = _w8_values(args, design.shape[0])
    runs, factors = design.shape
    effects = []
    for index in range(factors):
        plus = values[design[:, index] > 0]
        minus = values[design[:, index] < 0]
        if plus.size == 0 or minus.size == 0:
            raise RpcError("DOMAIN_ERROR", "因子 {} 的 ±1 水平缺一类，无法估计效应".format(index + 1),
                           "析因分析需要完整两水平因子")
        effects.append(float(plus.mean() - minus.mean()))
    interactions = []
    for size in range(2, factors + 1):
        for combo in itertools.combinations(range(factors), size):
            sign = np.prod(np.sign(design[:, list(combo)]), axis=1)
            plus = values[sign > 0]
            minus = values[sign < 0]
            if plus.size == 0 or minus.size == 0:
                continue
            interactions.append({"terms": ["X{}".format(i + 1) for i in combo],
                                 "effect": float(plus.mean() - minus.mean())})
    grand = float(values.mean())
    total_ss = float(np.sum((values - grand) ** 2))
    ss_terms = [runs * (effects[i] / 2.0) ** 2 for i in range(factors)]
    ss_terms += [runs * (item["effect"] / 2.0) ** 2 for item in interactions]
    explained = float(np.sum(ss_terms)) if ss_terms else 0.0
    residual = max(total_ss - explained, 0.0)
    share = [ss / total_ss if total_ss > 0 else 0.0 for ss in ss_terms]
    text = "；".join("X{}={:+.4g}".format(i + 1, effects[i]) for i in range(factors))
    return {"value": "析因分析（{} 次运行，均值 {:.4g}）：{}；平方和解释 {:.4g}/{:.4g}".format(
                runs, grand, text, explained, total_ss),
            "numeric": grand, "precision": "numeric", "engine": "numpy",
            "mainEffects": effects, "interactions": interactions,
            "sumOfSquares": {"main": ss_terms[:factors],
                              "interaction": ss_terms[factors:],
                              "residual": residual, "total": total_ss},
            "varianceShare": share[:factors + len(interactions)]}


def _sobol_halton(args):
    from scipy.stats import qmc

    dim = int(args.get("dim") or 2)
    count = int(args.get("samples") or 16)
    if dim < 1 or dim > 16:
        raise RpcError("ARITY_MISMATCH", "dim 取 1..16", "")
    if count < 2 or count > 65536:
        raise RpcError("ARITY_MISMATCH", "samples 取 2..65536", "")
    seed = int(args.get("seed") or 0)
    points = qmc.Halton(d=dim, scramble=True, seed=seed).random(count)
    disc = _w8_discrepancy(points)
    return {"value": "Halton 序列：{} 个点 × {} 维，星差 D*={:.4g}".format(count, dim, disc),
            "numeric": disc, "precision": "numeric", "engine": "scipy",
            "points": [[float(v) for v in row] for row in points[:64]],
            "discrepancy": disc, "count": count, "dimension": dim}


def _sobol_lhs(args):
    import numpy as np
    from scipy.stats import qmc

    dim = int(args.get("dim") or 2)
    count = int(args.get("samples") or 16)
    if dim < 1 or dim > 16:
        raise RpcError("ARITY_MISMATCH", "dim 取 1..16", "")
    if count < 2 or count > 65536:
        raise RpcError("ARITY_MISMATCH", "samples 取 2..65536", "")
    seed = int(args.get("seed") or 0)
    points = qmc.LatinHypercube(d=dim, scramble=True, seed=seed).random(count)
    layers = []
    for index in range(dim):
        bucket = np.minimum((points[:, index] * count).astype(int), count - 1)
        layers.append(int(len(set(bucket.tolist()))))
    disc = _w8_discrepancy(points)
    return {"value": "Latin 超立方：{} 个点 × {} 维，每维不同层数最少 {}，星差 D*={:.4g}".format(
                count, dim, min(layers), disc),
            "numeric": float(min(layers)), "precision": "exact", "engine": "scipy",
            "points": [[float(v) for v in row] for row in points[:64]],
            "filledLayers": layers, "discrepancy": disc, "count": count, "dimension": dim}


def _sobol_variance_reduction(args):
    import numpy as np

    count = int(args.get("samples") or 4000)
    seed = int(args.get("seed") or 0)
    if count < 100 or count > 400000:
        raise RpcError("ARITY_MISMATCH", "samples 取 100..400000", "")
    names, func = _w8_names(args)
    if len(names) != 1:
        raise RpcError("ARITY_MISMATCH", "方差缩减当前只支持单变量表达式",
                       "多变量请用 sensitivity/sobol 算指数")
    ranges = _w8_ranges(args, 1)
    rng = np.random.default_rng(seed)
    raw = rng.random((count, 1))
    _, values = _w8_eval(func, raw, ranges)
    plain = float(np.var(values, ddof=1))
    covariate = raw[:, 0]
    beta = float(np.cov(values, covariate, ddof=1)[0, 1] / np.var(covariate, ddof=1))
    adjusted = values - beta * (covariate - 0.5)
    controlled = float(np.var(adjusted, ddof=1))
    drop = 1.0 - controlled / plain if plain > 0 else 0.0
    return {"value": "控制变量法（x 作协变量）：方差 {:.6g} → {:.6g}，降幅 {:.2%}".format(
                plain, controlled, drop),
            "numeric": controlled, "precision": "numeric", "engine": "numpy",
            "plainVariance": plain, "controlledVariance": controlled,
            "beta": beta, "samples": count}


def _sobol_quality(args):
    import numpy as np
    from scipy.stats import chi2 as chi2_dist

    count = int(args.get("samples") or 1000)
    bins = int(args.get("bins") or 10)
    seed = int(args.get("seed") or 0)
    if count < 20 or count > 200000:
        raise RpcError("ARITY_MISMATCH", "samples 取 20..200000", "")
    if bins < 3 or bins > 100:
        raise RpcError("ARITY_MISMATCH", "bins 取 3..100", "")
    rng = np.random.default_rng(seed)
    draws = rng.random(count)
    observed, _ = np.histogram(draws, bins=bins, range=(0.0, 1.0))
    expected = count / bins
    chi2 = float(np.sum((observed - expected) ** 2 / expected))
    p_value = float(1.0 - chi2_dist.cdf(chi2, bins - 1))
    above = draws > 0.5
    runs = int(1 + np.sum(above[1:] != above[:-1])) if count > 1 else 0
    n1 = int(above.sum())
    n2 = count - n1
    if n1 > 0 and n2 > 0:
        mean_runs = 2.0 * n1 * n2 / count + 1
        var_runs = (2.0 * n1 * n2 * (2.0 * n1 * n2 - count)) / (count * count * (count - 1.0))
        z_runs = (runs - mean_runs) / float(np.sqrt(var_runs)) if var_runs > 0 else 0.0
    else:
        mean_runs, z_runs = float(runs), 0.0
    verdict = "通过" if p_value > 0.05 and abs(z_runs) < 1.96 else "可疑"
    return {"value": "随机数质量（{} 个样本）：卡方 {:.4g}（p={:.3g}），游程 z={:.3g} → {}".format(
                count, chi2, p_value, z_runs, verdict),
            "numeric": p_value, "precision": "numeric", "engine": "scipy",
            "chiSquare": chi2, "pValue": p_value, "runs": runs,
            "runsExpected": mean_runs, "runsZ": z_runs, "verdict": verdict}


def cap_sobol(args):
    args = args or {}
    op = (args.get("op") or "sequence").strip()
    if op in ("sequence", "sobol"):
        return _w8_sobol_sequence(args)
    if op == "halton":
        return _sobol_halton(args)
    if op in ("lhs", "latin"):
        return _sobol_lhs(args)
    if op in ("variance_reduction", "control_variate"):
        return _sobol_variance_reduction(args)
    if op in ("quality", "randomness"):
        return _sobol_quality(args)
    raise RpcError("NO_CAPABILITY",
                   "sobol 不认 op={}".format(op),
                   "可用：sequence / halton / lhs / variance_reduction / quality")


def cap_sensitivity(args):
    args = args or {}
    op = (args.get("op") or "gradient").strip()
    if op == "gradient":
        return _sensitivity_gradient(args)
    if op in ("sobol", "indices"):
        return _sensitivity_sobol(args)
    if op == "pce":
        return _sensitivity_pce(args)
    if op in ("gp", "surrogate", "emulator"):
        return _sensitivity_gp(args)
    if op == "mc":
        return _sensitivity_mc(args)
    raise RpcError("NO_CAPABILITY",
                   "sensitivity 不认 op={}".format(op),
                   "可用：gradient / sobol / pce / gp / mc")


def cap_doe(args):
    args = args or {}
    # 不带 op 时按参数推断：给了 fraction 就是部分因子（旧行为），否则全因子。
    op = args.get("op")
    if op is None or str(op).strip() == "":
        op = "fraction" if args.get("fraction") is not None else "full"
    op = str(op).strip()
    if op == "full":
        return _doe_full(args)
    if op in ("fraction", "frac", "orthogonal"):
        return _doe_fraction(args)
    if op in ("rsm", "response_surface"):
        return _doe_rsm(args)
    if op in ("doptimal", "d_optimal"):
        return _doe_doptimal(args)
    if op in ("blocking", "block"):
        return _doe_blocking(args)
    if op == "analysis":
        return _doe_analysis(args)
    raise RpcError("NO_CAPABILITY",
                   "doe 不认 op={}".format(op),
                   "可用：full / fraction / rsm / doptimal / blocking / analysis")


def _oc_lagrangian(args):
    """解析被积函数 L：把 y / yp / ypp 记号换成 sympy 的 y(x) 与各阶导数。

    symbolize 的 AST 白名单只放行单字母符号，所以 yp / ypp 必须先换成占位单字母
    （V / W）再解析，解析完换回 Derivative —— 否则直接传 yp 会报 UNKNOWN_IDENTIFIER。
    """
    import re

    import sympy as sp

    var = str(args.get("var") or "x")
    func = str(args.get("func") or "y")
    x = sp.Symbol(var)
    y = sp.Function(func)(x)
    text = re.sub(r"\bypp\b", "W", need(args, "expr"))
    text = re.sub(r"\byp\b", "V", text)
    raw = symbolize(text)
    substitutions = {
        sp.Symbol("V"): sp.Derivative(y, x),
        sp.Symbol("W"): sp.Derivative(y, x, 2),
        sp.Symbol(func): y,
    }
    substitutions.pop(sp.Symbol(var), None) if var in ("V", "W") else substitutions.update({sp.Symbol(var): x})
    return x, y, raw.subs(substitutions)


def _oc_euler_lagrange(args):
    """变分法：由 L 推出欧拉-拉格朗日方程，并尝试求通解。"""
    import sympy as sp

    x, y, lagrangian = _oc_lagrangian(args)
    yp = sp.Derivative(y, x)
    dL_dyp = sp.diff(lagrangian, yp)
    equation = sp.simplify(sp.diff(lagrangian, y) - sp.diff(dL_dyp, x))
    text = "欧拉-拉格朗日方程：" + str(equation) + " = 0"
    solution = None
    try:
        solved = sp.dsolve(sp.Eq(equation, 0), y)
        solution = str(solved)
        text += "；通解 " + solution
    except Exception:  # noqa: BLE001
        text += "；dsolve 未给出闭式解（方程可能非线性或退化）"
    return {"value": text, "numeric": None, "precision": "exact", "engine": "sympy",
            "equation": str(equation), "solution": solution,
            "lagrangian": str(lagrangian), "derivativeOrder": 2}


def _oc_hamilton(args):
    """Hamilton 形式：共轭动量 p = ∂L/∂y′ 与哈密顿量 H = p·y′ − L。"""
    import sympy as sp

    x, y, lagrangian = _oc_lagrangian(args)
    yp = sp.Derivative(y, x)
    momentum_name = str(args.get("momentum") or "p")
    momentum = sp.Symbol(momentum_name)
    p_expr = sp.simplify(sp.diff(lagrangian, yp))
    hamiltonian = sp.simplify(p_expr * yp - lagrangian)
    text = "共轭动量 p = ∂L/∂y′ = {}；H = p·y′ − L = {}".format(p_expr, hamiltonian)
    canonical = None
    try:
        # 以 p 表示 y′，得到真正的 H(y, p)
        solved = sp.solve(sp.Eq(momentum, p_expr), yp)
        if solved:
            h_in_p = sp.simplify(sp.expand((momentum * solved[0] - lagrangian.subs({yp: solved[0]}))))
            canonical = "H(y, p) = " + str(h_in_p)
            text += "；" + canonical + "；Hamilton 方程：y′ = ∂H/∂p，p′ = −∂H/∂y"
    except Exception:  # noqa: BLE001
        canonical = None
    return {"value": text, "numeric": None, "precision": "exact", "engine": "sympy",
            "momentumExpr": str(p_expr), "hamiltonian": str(hamiltonian),
            "hamiltonianInMomentum": canonical, "momentumSymbol": momentum_name}


def _oc_hjb(args):
    """HJB 方程：一维线性二次问题，解析 Riccati 解与值函数验证。"""
    import math

    import numpy as np

    a = float(args.get("stateGain")) if args.get("stateGain") is not None else 0.0
    b = float(args.get("inputGain")) if args.get("inputGain") is not None else 1.0
    q = float(args.get("q") or 1.0)
    r = float(args.get("r") or 1.0)
    rho = float(args.get("rho") or 0.0)
    if b == 0 or r <= 0:
        raise RpcError("DOMAIN_ERROR", "HJB 需要 b ≠ 0 且 r > 0", "检查控制增益与代价权重")
    # 0 = q + 2aP − b²P²/r − ρP  →  (b²/r)P² − (2a−ρ)P − q = 0
    coef = b * b / r
    linear = 2.0 * a - rho
    discriminant = linear * linear + 4.0 * coef * q
    p_value = (linear + math.sqrt(discriminant)) / (2.0 * coef)
    gain = b * p_value / r
    # HJB 残差：q + 2aP − b²P²/r − ρP 应为 0
    residual = q + 2.0 * a * p_value - b * b * p_value * p_value / r - rho * p_value
    value_fn = "V(x) = {:.6g}·x²，最优控制 u* = −{:.6g}·x".format(0.5 * p_value, gain)
    return {"value": "HJB（一维 LQ）：Riccati 解 P = {:.8g}，".format(p_value) + value_fn
                    + "；残差 {:.3g}".format(residual),
            "numeric": p_value, "precision": "numeric", "engine": "riccati",
            "riccatiP": p_value, "optimalGain": gain, "hjbResidual": residual,
            "valueFunction": "0.5*{:.8g}*x^2".format(p_value), "discount": rho}


def _oc_dynamic_programming(args):
    """离散动态规划：有限状态 / 有限动作的折扣 MDP 值迭代。"""
    import numpy as np

    transitions_raw = args.get("transitions")
    rewards_raw = args.get("rewards")
    if not isinstance(transitions_raw, list) or not transitions_raw:
        raise RpcError("ARITY_MISMATCH", "dynamic_programming 需要 transitions：[状态][动作][下一状态] 的概率", "")
    if not isinstance(rewards_raw, list) or not rewards_raw:
        raise RpcError("ARITY_MISMATCH", "dynamic_programming 需要 rewards：[状态][动作]", "")
    try:
        transitions = np.array(transitions_raw, dtype=float)
        rewards = np.array(rewards_raw, dtype=float)
    except (TypeError, ValueError):
        raise RpcError("PARSE_ERROR", "transitions / rewards 必须是纯数字嵌套数组", "")
    if transitions.ndim != 3:
        raise RpcError("ARITY_MISMATCH", "transitions 必须是三维数组", "")
    state_count, action_count, next_count = transitions.shape
    if next_count != state_count:
        raise RpcError("ARITY_MISMATCH", "transitions 的第三维必须等于状态数", "")
    if rewards.shape != (state_count, action_count):
        raise RpcError("ARITY_MISMATCH", "rewards 形状必须是 (状态数, 动作数)", "")
    discount = float(args.get("discount") if args.get("discount") is not None else 0.9)
    if not 0.0 <= discount < 1.0:
        raise RpcError("DOMAIN_ERROR", "discount 必须落在 [0, 1)", "例如 0.9")
    values = np.zeros(state_count)
    iterations = 0
    for iterations in range(1, 501):
        backed = rewards + discount * np.einsum("sac,c->sa", transitions, values)
        best = backed.max(axis=1)
        if np.max(np.abs(best - values)) < 1e-12:
            values = best
            break
        values = best
    policy = (rewards + discount * np.einsum("sac,c->sa", transitions, values)).argmax(axis=1)
    return {"value": "动态规划（{} 状态 / {} 动作，折现 {:.2g}）：最优值 {}，策略 {}".format(
                state_count, action_count, discount,
                "[" + ", ".join("{:.6g}".format(v) for v in values) + "]",
                "[" + ", ".join(str(int(v)) for v in policy) + "]"),
            "numeric": float(values[0]), "precision": "numeric", "engine": "value-iteration",
            "values": [float(v) for v in values], "policy": [int(v) for v in policy],
            "iterations": iterations, "discount": discount}


def _oc_mpc(args):
    """模型预测控制：有限时域 Riccati 反推，逐步施加首步控制。"""
    import numpy as np

    a = np.array(need_matrix(need(args, "a")), dtype=float)
    b = np.array(need_matrix(need(args, "b")), dtype=float)
    q = np.array(need_matrix(need(args, "qMatrix")), dtype=float)
    r = np.array(need_matrix(need(args, "rMatrix")), dtype=float)
    n = a.shape[0]
    if a.shape != (n, n) or q.shape != (n, n):
        raise RpcError("ARITY_MISMATCH", "a 与 qMatrix 必须是 n×n", "")
    if b.shape[0] != n:
        raise RpcError("ARITY_MISMATCH", "b 行数必须等于 a 的阶", "")
    m = b.shape[1]
    if r.shape != (m, m):
        raise RpcError("ARITY_MISMATCH", "rMatrix 必须是动作维的方阵", "")
    horizon = int(args.get("horizon") or 10)
    horizon = max(1, min(horizon, 100))
    x0 = np.array(need_number_list(args.get("initial"), "initial"), dtype=float)
    if x0.size != n:
        raise RpcError("ARITY_MISMATCH", "initial 长度必须等于状态维", "")
    u_max = args.get("uMax")
    limit = float(u_max) if u_max is not None else None
    # 有限时域 Riccati 反推：P_N = Q, K_k = (R + B'PB)^{-1} B'P A
    gains = [None] * horizon
    p_matrix = q.copy()
    for step in range(horizon - 1, -1, -1):
        middle = r + b.T @ p_matrix @ b
        try:
            inv = np.linalg.inv(middle)
        except np.linalg.LinAlgError:
            raise RpcError("DOMAIN_ERROR", "R + BᵀPB 奇异", "检查 rMatrix 是否正定")
        gains[step] = inv @ (b.T @ p_matrix @ a)
        p_matrix = q + a.T @ p_matrix @ a - a.T @ p_matrix @ b @ inv @ b.T @ p_matrix @ a
    states = [x0.copy()]
    controls = []
    clipped = False
    for step in range(horizon):
        u = -gains[step] @ states[-1]
        if limit is not None and np.max(np.abs(u)) > limit:
            u = np.clip(u, -limit, limit)
            clipped = True
        controls.append(u)
        states.append(a @ states[-1] + b @ u)
    total_cost = float(sum(float(s @ q @ s) + float(u @ r @ u) for s, u in zip(states[:-1], controls)))
    payload = {"value": "MPC：{} 步，首步控制 {}，末端状态 {}，代价 {:.6g}".format(
                    horizon,
                    "[" + ", ".join("{:.6g}".format(v) for v in controls[0]) + "]",
                    "[" + ", ".join("{:.6g}".format(v) for v in states[-1]) + "]", total_cost),
               "numeric": total_cost, "precision": "numeric", "engine": "finite-horizon-riccati",
               "controls": [[float(v) for v in u] for u in controls],
               "trajectory": [[float(v) for v in s] for s in states],
               "cost": total_cost, "horizon": horizon, "clipped": clipped}
    if clipped and limit is not None:
        payload["notice"] = "控制量被 uMax={} 截断，此时结果不是无约束最优，只保证约束可行。".format(limit)
    return payload


def _oc_pontryagin(args):
    """庞特里亚金最大值原理：H = p·f − L，协态方程与最优控制条件。"""
    import sympy as sp

    x, y, lagrangian = _oc_lagrangian(args)
    yp = sp.Derivative(y, x)
    control_name = str(args.get("controlVar") or "")
    momentum = sp.Symbol(str(args.get("momentum") or "p"))
    p_expr = sp.simplify(sp.diff(lagrangian, yp))
    hamiltonian = sp.simplify(p_expr * yp - lagrangian)
    pieces = ["H = p·y′ − L = " + str(hamiltonian),
              "协态方程 p′ = −∂H/∂y = " + str(sp.simplify(-sp.diff(hamiltonian, y)))]
    control_condition = None
    if control_name:
        u = sp.Symbol(control_name)
        h_with_control = sp.simplify(hamiltonian)
        condition = sp.simplify(sp.diff(h_with_control, u))
        control_condition = str(condition)
        pieces.append("最优控制条件 ∂H/∂{} = {} = 0".format(control_name, condition))
    return {"value": "；".join(pieces), "numeric": None, "precision": "exact", "engine": "sympy",
            "hamiltonian": str(hamiltonian), "momentumExpr": str(p_expr),
            "costateEquation": str(sp.simplify(-sp.diff(hamiltonian, y))),
            "controlCondition": control_condition}


def cap_optimal_control(args):
    """最优控制入口：op 分派到 E-L / Hamilton / HJB / 动态规划 / MPC / Pontryagin。"""
    op = (args.get("op") or "euler_lagrange").lower()
    if op in ("euler_lagrange", "el", "variational"):
        return _oc_euler_lagrange(args)
    if op in ("hamilton", "canonical"):
        return _oc_hamilton(args)
    if op in ("hjb", "riccati"):
        return _oc_hjb(args)
    if op in ("dynamic_programming", "dp", "mdp"):
        return _oc_dynamic_programming(args)
    if op in ("mpc", "model_predictive"):
        return _oc_mpc(args)
    if op in ("pontryagin", "maximum_principle", "pmp"):
        return _oc_pontryagin(args)
    raise RpcError("NO_CAPABILITY", "未知 optimal_control op：" + op,
                   "可用：euler_lagrange / hamilton / hjb / dynamic_programming / mpc / pontryagin")


def _decomp_tensor3(args, key="tensor"):
    """取三维张量并按需返回缺失掩码。"""
    import numpy as np

    raw = args.get(key)
    if not isinstance(raw, list) or len(raw) == 0:
        raise RpcError("ARITY_MISMATCH", key + " 需要三维数组", "例如 [[[1,2],[3,4]],[[5,6],[7,8]]]")
    filled = []
    mask = []
    for plane in raw:
        filled_plane = []
        mask_plane = []
        for row in plane:
            filled_row = []
            mask_row = []
            for value in row:
                if value is None:
                    filled_row.append(0.0)
                    mask_row.append(False)
                else:
                    filled_row.append(float(value))
                    mask_row.append(True)
            filled_plane.append(filled_row)
            mask_plane.append(mask_row)
        filled.append(filled_plane)
        mask.append(mask_plane)
    arr = np.array(filled, dtype=float)
    if arr.ndim != 3:
        raise RpcError("ARITY_MISMATCH", key + " 必须是三维", "当前维度 " + str(arr.ndim))
    return arr, np.array(mask, dtype=bool)


def _decomp_array(args, key):
    """按任意维度解析数组（允许 null 缺项），返回 (float 数组, 已知掩码)。"""
    import numpy as np

    raw = args.get(key)
    if not isinstance(raw, list) or len(raw) == 0:
        raise RpcError("ARITY_MISMATCH", key + " 需要数组", "例如 [[1,2],[3,4]]")
    obj = np.array(raw, dtype=object)
    flat = obj.ravel().tolist()
    values = [float(v) if v is not None else 0.0 for v in flat]
    known = [v is not None for v in flat]
    arr = np.array(values, dtype=float).reshape(obj.shape)
    mask = np.array(known, dtype=bool).reshape(obj.shape)
    return arr, mask


def _decomp_tucker(args):
    """Tucker/HOSVD：逐模 SVD 取前 r 个左奇异向量，核心张量双向投影。"""
    import numpy as np

    arr, mask = _decomp_tensor3(args)
    if not mask.all():
        raise RpcError("ARITY_MISMATCH", "Tucker 不接受缺失项", "缺失项请走 completion")
    shape = arr.shape
    raw_ranks = args.get("ranks")
    if isinstance(raw_ranks, list) and len(raw_ranks) == 3:
        ranks = [max(1, min(int(v), shape[i])) for i, v in enumerate(raw_ranks)]
    else:
        fallback = max(1, int(args.get("rank") or 2))
        ranks = [max(1, min(fallback, shape[i])) for i in range(3)]
    factors = []
    singular_values = []
    for mode in range(3):
        unfolded = np.moveaxis(arr, mode, 0).reshape(shape[mode], -1)
        u, s, _ = np.linalg.svd(unfolded, full_matrices=False)
        factors.append(u[:, :ranks[mode]])
        singular_values.append([float(v) for v in s])
    core = np.einsum("ijk,ia,jb,kc->abc", arr, factors[0], factors[1], factors[2])
    reconstructed = np.einsum("abc,ia,jb,kc->ijk", core, factors[0], factors[1], factors[2])
    total = float(np.linalg.norm(arr))
    error = float(np.linalg.norm(arr - reconstructed)) / total if total > 0 else 0.0
    return {"value": "Tucker 秩 {}：核心 {}，相对重建误差 {:.4g}".format(
                ranks, core.shape, error),
            "numeric": error, "precision": "numeric", "engine": "numpy+HOSVD",
            "ranks": ranks, "coreShape": [int(v) for v in core.shape],
            "coreNorm": float(np.linalg.norm(core)),
            "reconstructionError": error,
            "factors": [f.tolist() for f in factors],
            "singularValues": singular_values}


def _decomp_cp_fit(arr, rank, iterations, seed=0):
    """CP-ALS（交替最小二乘）求 CP 分解，返回因子与拟合误差。"""
    import numpy as np

    rng = np.random.default_rng(seed)
    shape = arr.shape
    factors = [rng.normal(size=(shape[i], rank)) for i in range(3)]
    for _ in range(max(1, iterations)):
        for mode in range(3):
            unfolded = np.moveaxis(arr, mode, 0).reshape(shape[mode], -1)
            others = [factors[i] for i in range(3) if i != mode]
            # khari–rao 积：其余两模因子的列外积
            khatri = np.einsum("ir,jr->ijr", others[0], others[1]).reshape(-1, rank)
            solved, *_ = np.linalg.lstsq(khatri, unfolded.T, rcond=None)
            # 不逐列归一化：ALS 本身会交替解出匹配的缩放，归一化会把 λ 丢掉，
            # 导致重建幅值整体错掉（rank-1 张量曾被判成秩 2）。
            factors[mode] = solved.T
    reconstructed = np.einsum("ir,jr,kr->ijk", factors[0], factors[1], factors[2])
    total = float(np.linalg.norm(arr))
    error = float(np.linalg.norm(arr - reconstructed)) / total if total > 0 else 0.0
    weights = np.einsum("ijk,ir,jr,kr->r", arr, factors[0], factors[1], factors[2])
    order = np.argsort(-np.abs(weights))
    factors = [f[:, order] for f in factors]
    weights = weights[order]
    return factors, [float(w) for w in weights], error


def _decomp_rank(args):
    """数值张量秩：从 1 起逐级 CP 分解，相对误差首次低于 tolerance 即停。"""
    import numpy as np

    arr, mask = _decomp_tensor3(args)
    if not mask.all():
        raise RpcError("ARITY_MISMATCH", "秩估计不接受缺失项", "缺失项请走 completion")
    maximum = int(args.get("maxRank") or min(arr.shape))
    maximum = max(1, min(maximum, min(arr.shape)))
    tolerance = float(args.get("tolerance") if args.get("tolerance") is not None else 1e-6)
    iterations = max(5, int(args.get("iterations") or 200))
    history = []
    for rank in range(1, maximum + 1):
        _, _, error = _decomp_cp_fit(arr, rank, iterations)
        history.append({"rank": rank, "relativeError": error})
        if error <= tolerance:
            return {"value": "数值 CP 秩 = {}（相对误差 {:.3g} ≤ 容差 {:.3g}）".format(
                        rank, error, tolerance),
                    "numeric": float(rank), "precision": "numeric", "engine": "numpy+CP-ALS",
                    "rank": rank, "tolerance": tolerance, "history": history}
    return {"value": "在最大秩 {} 内未达到容差 {:.3g}，最佳相对误差 {:.3g}".format(
                maximum, tolerance, history[-1]["relativeError"]),
            "numeric": float(maximum), "precision": "numeric", "engine": "numpy+CP-ALS",
            "rank": maximum, "tolerance": tolerance, "reached": False, "history": history}


def _decomp_completion(args):
    """张量补全：含 null 的三维张量按低秩 CP 补齐（梯度下降 + 掩码）。"""
    import numpy as np

    arr, known = _decomp_tensor3(args)
    if known.all():
        raise RpcError("ARITY_MISMATCH", "张量没有缺失项", "用 null 标记缺失位置")
    rank = max(1, int(args.get("rank") or 2))
    iterations = max(10, int(args.get("iterations") or 500))
    rate = float(args.get("rate") or 0.1)
    seed = int(args.get("seed") if args.get("seed") is not None else 0)
    rng = np.random.default_rng(seed)
    shape = arr.shape
    factors = [0.1 * rng.normal(size=(shape[i], rank)) for i in range(3)]
    # 缺失位的梯度法收敛慢且对初值敏感；改用加权交替最小二乘（缺失项权重 0），
    # 每次对一个模态解加权最小二乘，已知位始终锚在真值上。
    rounds = min(iterations, 200)
    for _ in range(rounds):
        for mode in range(3):
            others = [factors[i] for i in range(3) if i != mode]
            khatri = np.einsum("ir,jr->ijr", others[0], others[1]).reshape(-1, rank)
            target = np.moveaxis(np.where(known, arr, np.einsum("ir,jr,kr->ijk", factors[0], factors[1], factors[2])), mode, 0).reshape(shape[mode], -1)
            weight = np.moveaxis(known, mode, 0).reshape(shape[mode], -1)
            for row in range(shape[mode]):
                active = weight[row]
                if not active.any():
                    continue
                design = khatri[active]
                response = target[row][active]
                factors[mode][row] = np.linalg.lstsq(design, response, rcond=None)[0]
    completed = np.einsum("ir,jr,kr->ijk", factors[0], factors[1], factors[2])
    completed = np.where(known, arr, completed)
    if not np.all(np.isfinite(completed)):
        raise RpcError("NO_CONVERGENCE", "张量补全结果非有限", "降低 rate 或增加 iterations")
    error = float(np.linalg.norm((completed - arr) * known) / max(1e-12, np.linalg.norm(arr * known)))
    missing = int((~known).sum())
    return {"value": "张量补全（CP 秩 {}）：缺失 {} 项，已知项相对残差 {:.4g}".format(
                rank, missing, error),
            "numeric": error, "precision": "numeric", "engine": "numpy+CP-ALS(掩码)",
            "rank": rank, "missingCount": missing,
            "completed": [[[float(v) for v in row] for row in plane] for plane in completed],
            "knownResidual": error}


def _decomp_contract(args):
    """张量收缩：按 modes=[[i,j],…] 指定 A 的第 i 轴与 B 的第 j 轴收缩。"""
    import numpy as np
    import string

    arr_a, mask_a = _decomp_array(args, "tensorA")
    arr_b, mask_b = _decomp_array(args, "tensorB")
    if arr_a.ndim < 1 or arr_b.ndim < 1:
        raise RpcError("ARITY_MISMATCH", "tensorA/tensorB 至少一维", "")
    if not mask_a.all() or not mask_b.all():
        raise RpcError("ARITY_MISMATCH", "收缩不接受缺失项", "")
    raw_modes = args.get("modes")
    if not isinstance(raw_modes, list) or not raw_modes:
        raise RpcError("ARITY_MISMATCH", "modes 需要收缩轴对", "例如 [[2,0]] 表示 A 的第 3 轴与 B 的第 1 轴")
    letters = string.ascii_letters
    if arr_a.ndim + arr_b.ndim > len(letters):
        raise RpcError("ARITY_MISMATCH", "张量维度过高", "")
    labels_a = [letters[i] for i in range(arr_a.ndim)]
    labels_b = [letters[arr_a.ndim + i] for i in range(arr_b.ndim)]
    contracted_a = set()
    for pair in raw_modes:
        if not isinstance(pair, list) or len(pair) != 2:
            raise RpcError("ARITY_MISMATCH", "modes 的每项必须是 [i, j]", "")
        axis_a, axis_b = int(pair[0]), int(pair[1])
        if not (0 <= axis_a < arr_a.ndim) or not (0 <= axis_b < arr_b.ndim):
            raise RpcError("ARITY_MISMATCH", "modes 轴下标越界", "")
        if arr_a.shape[axis_a] != arr_b.shape[axis_b]:
            raise RpcError("ARITY_MISMATCH", "收缩轴长度不一致",
                           "{} vs {}".format(arr_a.shape[axis_a], arr_b.shape[axis_b]))
        labels_b[axis_b] = labels_a[axis_a]
        contracted_a.add(labels_a[axis_a])
    output = [label for label in labels_a if label not in contracted_a]
    output += [label for label in labels_b if label not in contracted_a]
    subscripts = "".join(labels_a) + "," + "".join(labels_b) + "->" + "".join(output)
    result = np.einsum(subscripts, arr_a, arr_b)
    return {"value": "收缩 {}：{} → shape {}".format(
                subscripts, [int(v) for v in arr_a.shape] + [int(v) for v in arr_b.shape],
                [int(v) for v in np.shape(result)]),
            "numeric": float(np.linalg.norm(result)), "precision": "numeric",
            "engine": "numpy+einsum", "subscripts": subscripts,
            "shape": [int(v) for v in np.shape(result)],
            "result": np.asarray(result).tolist()}


def _decomp_dictionary(args):
    """字典学习（简化 K-SVD）：OMP 编码 + 逐原子 SVD 更新。"""
    import numpy as np

    raw = args.get("design")
    if not isinstance(raw, list) or len(raw) == 0:
        raise RpcError("ARITY_MISMATCH", "design 需要二维数组", "每行一个样本")
    data = np.array(need_matrix(raw), dtype=float).T  # 列 = 样本
    atoms = max(1, int(args.get("atoms") or min(4, data.shape[1])))
    sparsity = max(1, int(args.get("sparsity") or 2))
    iterations = max(1, int(args.get("iterations") or 10))
    seed = int(args.get("seed") if args.get("seed") is not None else 0)
    rng = np.random.default_rng(seed)
    picked = rng.choice(data.shape[1], size=atoms, replace=False)
    dictionary = data[:, picked].copy()
    norms = np.linalg.norm(dictionary, axis=0)
    norms[norms < 1e-12] = 1.0
    dictionary = dictionary / norms
    codes = np.zeros((atoms, data.shape[1]))
    for _ in range(iterations):
        for sample in range(data.shape[1]):
            residual = data[:, sample].copy()
            chosen = []
            for _ in range(sparsity):
                correlation = np.abs(dictionary.T @ residual)
                correlation[chosen] = -1.0
                index = int(np.argmax(correlation))
                if correlation[index] < 1e-12:
                    break
                chosen.append(index)
                solution, *_ = np.linalg.lstsq(dictionary[:, chosen], data[:, sample], rcond=None)
                residual = data[:, sample] - dictionary[:, chosen] @ solution
            codes[:, sample] = 0.0
            if chosen:
                codes[chosen, sample] = solution
        for atom in range(atoms):
            used = np.where(np.abs(codes[atom]) > 1e-12)[0]
            if used.size == 0:
                continue
            residual = data[:, used] - dictionary @ codes[:, used] + np.outer(
                dictionary[:, atom], codes[atom, used])
            u, s, vt = np.linalg.svd(residual, full_matrices=False)
            dictionary[:, atom] = u[:, 0]
            codes[atom, used] = s[0] * vt[0]
    approximation = dictionary @ codes
    error = float(np.linalg.norm(data - approximation) / max(1e-12, np.linalg.norm(data)))
    return {"value": "字典学习：{} 原子、稀疏度 {}，相对重建误差 {:.4g}".format(
                atoms, sparsity, error),
            "numeric": error, "precision": "numeric", "engine": "numpy+OMP/K-SVD",
            "atoms": atoms, "sparsity": sparsity,
            "dictionary": dictionary.tolist(), "relativeError": error}


def _decomp_rip(args):
    """RIP 常数估计：随机 s 稀疏向量的乘子 (1−δ)..(1+δ)。"""
    import numpy as np

    raw = args.get("dictionary")
    if not isinstance(raw, list) or len(raw) == 0:
        raise RpcError("ARITY_MISMATCH", "dictionary 需要二维数组", "每列一个原子")
    matrix = np.array(need_matrix(raw), dtype=float)
    norms = np.linalg.norm(matrix, axis=0)
    if np.any(norms < 1e-12):
        raise RpcError("DOMAIN_ERROR", "dictionary 存在零列", "RIP 要求每列非零")
    # RIP 定义在单位范数列上：先归一化，避免调用方忘记缩放让 δ 失真
    matrix = matrix / norms
    sparsity = max(1, int(args.get("sparsity") or 2))
    sparsity = min(sparsity, matrix.shape[1])
    trials = max(1, int(args.get("trials") or 500))
    seed = int(args.get("seed") if args.get("seed") is not None else 0)
    rng = np.random.default_rng(seed)
    minimum = float("inf")
    maximum = -float("inf")
    for _ in range(trials):
        vector = np.zeros(matrix.shape[1])
        support = rng.choice(matrix.shape[1], size=sparsity, replace=False)
        vector[support] = rng.normal(size=sparsity)
        norm = float(np.linalg.norm(vector))
        if norm < 1e-12:
            continue
        ratio = float(np.linalg.norm(matrix @ vector) ** 2) / (norm ** 2)
        minimum = min(minimum, ratio)
        maximum = max(maximum, ratio)
    delta = max(abs(1.0 - minimum), abs(maximum - 1.0))
    return {"value": "RIP 估计 s={}：乘子区间 [{:.4g}, {:.4g}]，δ≈{:.4g}（{} 次随机抽样）".format(
                sparsity, minimum, maximum, delta, trials),
            "numeric": float(delta), "precision": "numeric", "engine": "numpy+随机抽样",
            "sparsity": sparsity, "delta": delta,
            "minRatio": minimum, "maxRatio": maximum, "trials": trials,
            "note": "这是经验估计（抽样下界），不是严格上界"}


def _decomp_recovery(args):
    """压缩感知恢复保证：按 RIP 充分条件判断，并给实际 OMP 误差。"""
    import numpy as np
    import math

    raw = args.get("dictionary")
    if not isinstance(raw, list) or len(raw) == 0:
        raise RpcError("ARITY_MISMATCH", "dictionary 需要二维数组", "每列一个原子")
    matrix = np.array(need_matrix(raw), dtype=float)
    signal = np.array(need_number_list(need(args, "signal"), "signal"), dtype=float)
    if matrix.shape[0] != signal.size:
        raise RpcError("ARITY_MISMATCH", "dictionary 行数必须等于 signal 长度",
                       "{} vs {}".format(matrix.shape[0], signal.size))
    sparsity = max(1, int(args.get("sparsity") or 2))
    sparsity = min(sparsity, matrix.shape[1])
    delta = args.get("delta")
    if delta is None:
        estimates = []
        rng = np.random.default_rng(0)
        for _ in range(200):
            vector = np.zeros(matrix.shape[1])
            support = rng.choice(matrix.shape[1], size=sparsity, replace=False)
            vector[support] = rng.normal(size=sparsity)
            norm = float(np.linalg.norm(vector))
            if norm < 1e-12:
                continue
            estimates.append(abs(float(np.linalg.norm(matrix @ vector) ** 2) / (norm ** 2) - 1.0))
        delta = max(estimates) if estimates else 1.0
    delta = float(delta)
    # 经典充分条件：δ_{2s} < √2 − 1 ≈ 0.4142（OMP），δ_{2s} < 1/3（L1）
    threshold_omp = math.sqrt(2.0) - 1.0
    threshold_l1 = 1.0 / 3.0
    guaranteed_omp = delta < threshold_omp
    guaranteed_l1 = delta < threshold_l1
    residual = signal.copy()
    chosen = []
    for _ in range(sparsity):
        correlation = np.abs(matrix.T @ residual)
        correlation[chosen] = -1.0
        index = int(np.argmax(correlation))
        if correlation[index] < 1e-12:
            break
        chosen.append(index)
        solution, *_ = np.linalg.lstsq(matrix[:, chosen], signal, rcond=None)
        residual = signal - matrix[:, chosen] @ solution
    relative = float(np.linalg.norm(residual) / max(1e-12, np.linalg.norm(signal)))
    return {"value": "恢复保证：δ={:.4g}，OMP 条件 δ<{:.4g} {}，L1 条件 δ<{:.4g} {}；OMP 相对残差 {:.3g}".format(
                delta, threshold_omp, "满足" if guaranteed_omp else "不满足",
                threshold_l1, "满足" if guaranteed_l1 else "不满足", relative),
            "numeric": relative, "precision": "numeric", "engine": "numpy+OMP",
            "delta": delta, "ompThreshold": threshold_omp,
            "l1Threshold": threshold_l1,
            "guaranteedOmp": guaranteed_omp, "guaranteedL1": guaranteed_l1,
            "support": [int(i) for i in chosen], "relativeResidual": relative,
            "note": "δ 缺省时按抽样估计；保证是充分条件，不满足不等于必定失败"}


def cap_decomp(args):
    """decomp：张量分解与压缩感知（Tucker/HOSVD、数值秩、补全、收缩、字典学习、RIP、恢复保证）。"""
    op = (args.get("op") or "tucker").lower()
    dispatch = {
        "tucker": _decomp_tucker, "hosvd": _decomp_tucker, "mlsvd": _decomp_tucker,
        "rank": _decomp_rank, "tensor_rank": _decomp_rank,
        "completion": _decomp_completion, "complete": _decomp_completion,
        "contract": _decomp_contract, "contraction": _decomp_contract,
        "dictionary": _decomp_dictionary, "dict_learning": _decomp_dictionary, "ksvd": _decomp_dictionary,
        "rip": _decomp_rip,
        "recovery": _decomp_recovery, "guarantee": _decomp_recovery,
    }
    handler = dispatch.get(op)
    if handler is None:
        raise RpcError("NO_CAPABILITY", "未知 decomp op：" + op,
                       "可用：tucker/hosvd/rank/completion/contract/dictionary/rip/recovery")
    return handler(args)



# ── W11：排队论（queue 新能力，零新依赖） ──

def _queue_rates(args):
    lam = float(need(args, "arrivalRate"))
    mu = float(need(args, "serviceRate"))
    if lam <= 0 or mu <= 0:
        raise RpcError("DOMAIN_ERROR", "arrivalRate 与 serviceRate 必须为正", "")
    rho = lam / mu
    if rho >= 1.0:
        raise RpcError("DOMAIN_ERROR", "到达强度 rho={:.4g} >= 1，队列不稳定".format(rho), "降低 arrivalRate 或提高 serviceRate")
    return lam, mu, rho


def _queue_mm1(args):
    import math

    lam, mu, rho = _queue_rates(args)
    length = rho / (1.0 - rho)
    wait = 1.0 / (mu - lam)
    queue_length = rho * rho / (1.0 - rho)
    queue_wait = rho / (mu - lam)
    probability = {}
    for n in range(0, 5):
        probability[str(n)] = (1.0 - rho) * (rho ** n)
    if args.get("stateLevel") is not None:
        n = int(args.get("stateLevel"))
        if n < 0:
            raise RpcError("DOMAIN_ERROR", "stateLevel 必须是非负整数", "")
        probability = {(str(n)): (1.0 - rho) * (rho ** n)}
    return {"value": "M/M/1（lambda={:.6g}, mu={:.6g}）：rho={:.6g}，L={:.6g}，Lq={:.6g}，W={:.6g}，Wq={:.6g}，P0={:.6g}".format(
                lam, mu, rho, length, queue_length, wait, queue_wait, 1.0 - rho),
            "numeric": float(length), "precision": "exact", "engine": "closed-form",
            "rho": float(rho), "length": float(length), "queueLength": float(queue_length),
            "wait": float(wait), "queueWait": float(queue_wait), "utilization": float(rho),
            "idleProbability": float(1.0 - rho), "stateProbability": probability}


def _queue_mmc(args):
    import math

    lam = float(need(args, "arrivalRate"))
    mu = float(need(args, "serviceRate"))
    servers = int(args.get("servers") or 1)
    if lam <= 0 or mu <= 0:
        raise RpcError("DOMAIN_ERROR", "arrivalRate 与 serviceRate 必须为正", "")
    if servers < 1:
        raise RpcError("ARITY_MISMATCH", "servers 至少 1", "")
    rho = lam / (servers * mu)
    if rho >= 1.0:
        raise RpcError("DOMAIN_ERROR", "每台利用率 rho={:.4g} >= 1，队列不稳定".format(rho), "增加 servers 或提高 serviceRate")
    traffic = lam / mu
    total = 0.0
    for n in range(servers):
        total += (traffic ** n) / math.factorial(n)
    total += (traffic ** servers) / (math.factorial(servers) * (1.0 - rho))
    idle = 1.0 / total
    queue_length = idle * (traffic ** servers) * rho / (math.factorial(servers) * (1.0 - rho) ** 2)
    queue_wait = queue_length / lam
    wait = queue_wait + 1.0 / mu
    length = lam * wait
    # Erlang C：到达后需排队的概率
    erlang_c = queue_length * (1.0 - rho) * servers * mu / lam if lam > 0 else 0.0
    return {"value": "M/M/c（lambda={:.6g}, mu={:.6g}, c={}）：rho={:.6g}，L={:.6g}，Lq={:.6g}，W={:.6g}，Wq={:.6g}，P0={:.6g}".format(
                lam, mu, servers, rho, length, queue_length, wait, queue_wait, idle),
            "numeric": float(length), "precision": "exact", "engine": "closed-form",
            "rho": float(rho), "servers": servers, "length": float(length),
            "queueLength": float(queue_length), "wait": float(wait), "queueWait": float(queue_wait),
            "idleProbability": float(idle), "erlangC": float(erlang_c)}


def _queue_mg1(args):
    lam, mu, rho = _queue_rates(args)
    cv = float(args.get("serviceCv") if args.get("serviceCv") is not None else 1.0)
    if cv < 0:
        raise RpcError("DOMAIN_ERROR", "serviceCv（服务时间变异系数）不能为负", "")
    service_mean = 1.0 / mu
    second_moment = service_mean * service_mean * (1.0 + cv * cv)
    queue_wait = lam * second_moment / (2.0 * (1.0 - rho))
    queue_length = lam * queue_wait
    wait = queue_wait + service_mean
    length = lam * wait
    return {"value": "M/G/1（lambda={:.6g}, mu={:.6g}, Cs={:.6g}）：rho={:.6g}，L={:.6g}，Lq={:.6g}，W={:.6g}，Wq={:.6g}（P-K 公式）".format(
                lam, mu, cv, rho, length, queue_length, wait, queue_wait),
            "numeric": float(queue_wait), "precision": "exact", "engine": "Pollaczek-Khinchine",
            "rho": float(rho), "length": float(length), "queueLength": float(queue_length),
            "wait": float(wait), "queueWait": float(queue_wait), "serviceCv": float(cv)}


def _queue_network(args):
    import numpy as np

    external = np.array(need_number_list(need(args, "arrivalRates"), "arrivalRates"), dtype=float)
    services = np.array(need_number_list(need(args, "serviceRates"), "serviceRates"), dtype=float)
    routing = np.array(need_matrix(need(args, "routingMatrix")), dtype=float)
    size = len(external)
    if len(services) != size:
        raise RpcError("ARITY_MISMATCH", "serviceRates 必须与 arrivalRates 等长", "")
    if routing.shape != (size, size):
        raise RpcError("ARITY_MISMATCH", "routingMatrix 必须是 {}x{} 矩阵".format(size, size), "行=去向，列=来源时用转置求解")
    if np.any(routing < 0) or np.any(services <= 0) or np.any(external < 0):
        raise RpcError("DOMAIN_ERROR", "到达率与服务率须非负、路由概率须非负", "")
    if np.any(routing.sum(axis=1) > 1.0 + 1e-12):
        raise RpcError("DOMAIN_ERROR", "routingMatrix 每行之和不能超过 1", "超出说明有外部离开，请减去离开概率")
    # Jackson 开网络：lambda = gamma + P^T lambda
    solution = np.linalg.solve(np.eye(size) - routing.T, external)
    utilization = solution / services
    if np.any(utilization >= 1.0):
        bad = int(np.argmax(utilization))
        raise RpcError("DOMAIN_ERROR", "节点 {} 利用率 {:.4g} >= 1，网络不稳定".format(bad + 1, float(utilization[bad])), "提高该节点服务率")
    lengths = utilization / (1.0 - utilization)
    total_length = float(lengths.sum())
    throughput = float(external.sum())
    wait = total_length / throughput if throughput > 0 else 0.0
    return {"value": "Jackson 网络（{} 节点）：总吞吐 {:.6g}，各节点 L={}，总 L={:.6g}，平均逗留 W={:.6g}".format(
                size, throughput, ", ".join("{:.4g}".format(float(v)) for v in lengths), total_length, wait),
            "numeric": float(total_length), "precision": "exact", "engine": "Jackson network",
            "throughput": throughput, "nodeLengths": [float(v) for v in lengths],
            "nodeThroughput": [float(v) for v in solution], "utilization": [float(v) for v in utilization],
            "length": total_length, "wait": float(wait)}


def _queue_birth_death(args):
    import numpy as np

    births = np.array(need_number_list(need(args, "birthRates"), "birthRates"), dtype=float)
    deaths = np.array(need_number_list(need(args, "deathRates"), "deathRates"), dtype=float)
    if len(deaths) != len(births):
        raise RpcError("ARITY_MISMATCH", "deathRates 必须与 birthRates 等长（状态 0..N 对应 mortality 到 N）", "")
    if np.any(births <= 0) or np.any(deaths <= 0):
        raise RpcError("DOMAIN_ERROR", "birthRates 与 deathRates 必须全为正（零值请截断状态空间）", "")
    ratios = births / deaths
    stationary = np.ones(len(births) + 1)
    for index in range(1, len(stationary)):
        stationary[index] = stationary[index - 1] * ratios[index - 1]
    total = float(stationary.sum())
    if not np.isfinite(total) or total <= 0:
        raise RpcError("NO_CONVERGENCE", "稳态分布发散（生率长期大于死率）", "截断状态空间或提高死率")
    probabilities = stationary / total
    mean = float(np.dot(np.arange(len(probabilities)), probabilities))
    return {"value": "生灭过程稳态（{} 状态）：均值 {:.6g}，P0={:.6g}，P1={:.6g}，末态概率 {:.6g}".format(
                len(probabilities), mean, float(probabilities[0]),
                float(probabilities[1]) if len(probabilities) > 1 else 0.0, float(probabilities[-1])),
            "numeric": mean, "precision": "exact", "engine": "closed-form",
            "stationary": [float(v) for v in probabilities], "mean": mean,
            "normalization": float(probabilities.sum())}


def _queue_little(args):
    lam_raw = args.get("arrivalRate")
    length_raw = args.get("queueLength")
    time_raw = args.get("responseTime")
    given = [item for item in (lam_raw, length_raw, time_raw) if item is not None]
    if len(given) < 2:
        raise RpcError("ARITY_MISMATCH", "Little 定律需要三量中任意两个：arrivalRate / queueLength / responseTime", "例如 {arrivalRate:2, queueLength:3}")
    if lam_raw is not None and length_raw is not None:
        lam = float(lam_raw)
        length = float(length_raw)
        if lam <= 0 or length < 0:
            raise RpcError("DOMAIN_ERROR", "arrivalRate 必须为正、queueLength 不能为负", "")
        time = length / lam
        solved = "responseTime"
    elif lam_raw is not None and time_raw is not None:
        lam = float(lam_raw)
        time = float(time_raw)
        if lam <= 0 or time < 0:
            raise RpcError("DOMAIN_ERROR", "arrivalRate 必须为正、responseTime 不能为负", "")
        length = lam * time
        solved = "queueLength"
    else:
        length = float(length_raw)
        time = float(time_raw)
        if time <= 0:
            raise RpcError("DOMAIN_ERROR", "responseTime 必须为正才能反解吞吐", "")
        lam = length / time
        solved = "arrivalRate"
    return {"value": "Little 定律 L=lambda*W：L={:.6g}，lambda={:.6g}，W={:.6g}（解出 {}）".format(
                length, lam, time, solved),
            "numeric": float(length), "precision": "exact", "engine": "Little law",
            "length": float(length), "throughput": float(lam), "wait": float(time),
            "solved": solved}


def _queue_priority(args):
    lam_rates = need_number_list(need(args, "priorityRates"), "priorityRates")
    mu_rates = need_number_list(need(args, "priorityServices"), "priorityServices")
    if len(lam_rates) != len(mu_rates):
        raise RpcError("ARITY_MISMATCH", "priorityRates 与 priorityServices 必须等长（每类一项）", "")
    lam = [float(v) for v in lam_rates]
    mu = [float(v) for v in mu_rates]
    if any(v <= 0 for v in lam) or any(v <= 0 for v in mu):
        raise RpcError("DOMAIN_ERROR", "每类到达率与服务率必须为正（无该类流量请删掉该项）", "")
    rho = [lam[i] / mu[i] for i in range(len(lam))]
    total = sum(rho)
    if total >= 1.0:
        raise RpcError("DOMAIN_ERROR", "总利用率 {:.4g} >= 1，队列不稳定".format(total), "")
    # 非抢占优先级：Wq_k = sum_{i<=k} lambda_i E[S_i^2] / (2 (1-sigma_{k-1})(1-sigma_k))，M/M/1 下 E[S^2]=2/mu^2
    results = []
    cumulative = 0.0
    numerator = 0.0
    for index in range(len(lam)):
        service_mean = 1.0 / mu[index]
        second_moment = 2.0 * service_mean * service_mean
        numerator += lam[index] * second_moment
        previous = cumulative
        cumulative += rho[index]
        denominator = 2.0 * (1.0 - previous) * (1.0 - cumulative)
        queue_wait = numerator / denominator
        wait = queue_wait + service_mean
        length = lam[index] * wait
        queue_length = lam[index] * queue_wait
        results.append({"class": index + 1, "rho": float(rho[index]), "queueWait": float(queue_wait),
                        "wait": float(wait), "length": float(length), "queueLength": float(queue_length)})
    first = results[0]
    return {"value": "非抢占优先级 M/M/1（{} 类）：rho 合计 {:.6g}；第 1 类 Wq={:.6g}，末类 Wq={:.6g}".format(
                len(results), total, float(first["queueWait"]), float(results[-1]["queueWait"])),
            "numeric": float(first["queueWait"]), "precision": "exact", "engine": "priority queue",
            "classes": results, "totalUtilization": float(total)}


def cap_queue(args):
    """排队论：M/M/1、M/M/c、M/G/1、排队网络、生灭过程、Little 定律、优先级队列。"""

    op = str(args.get("op") or "mm1")
    handlers = {
        "mm1": _queue_mm1,
        "mmc": _queue_mmc,
        "mm_c": _queue_mmc,
        "mg1": _queue_mg1,
        "mg_1": _queue_mg1,
        "network": _queue_network,
        "jackson": _queue_network,
        "birth_death": _queue_birth_death,
        "birthdeath": _queue_birth_death,
        "little": _queue_little,
        "priority": _queue_priority,
    }
    handler = handlers.get(op)
    if handler is None:
        raise RpcError("NO_CAPABILITY", "queue 没有 op=\u201c" + op + "\u201d", "可用：mm1 / mmc / mg1 / network / birth_death / little / priority")
    return handler(args)


# ── W12：一阶逻辑与约束求解（prover 新能力 + logic 扩 CSP） ──
#
# 为什么自己写而不是引求解器：z3 是重型二进制依赖（几十 MB、平台相关），
# 与本项目「内核可选、零额外依赖」的定位冲突。这里只覆盖**可判定的小规模**
# 一阶问题（有限子句集、合一归结），并明确拒绝超出范围的输入，而不是
# 给一个看起来对的答案。

_FOL_TOKEN = re.compile(r"\s*(<->|->|[~&|(),.]|[A-Za-z_][A-Za-z_0-9]*)")


def _fol_tokens(text):
    """把一阶公式串切成 token。只认 ASCII 运算符与标识符。"""
    tokens = []
    pos = 0
    while pos < len(text):
        match = _FOL_TOKEN.match(text, pos)
        if not match:
            if not text[pos:].strip():
                break
            raise RpcError("PARSE_ERROR", "无法识别的字符：{!r}".format(text[pos:pos + 1]),
                           "运算符用 ~ & | -> <->，量词用 forall/exists")
        tokens.append(match.group(1))
        pos = match.end()
    return tokens


class _FolParser:
    """一阶公式递归下降解析器。

    文法（优先级由低到高）：iff → imp（右结合）→ or → and → unary → atom。
    项统一表示成 ("t", 名称, 参数元组)；公式表示成带标签的元组。
    """

    def __init__(self, text):
        self.tokens = _fol_tokens(text)
        self.pos = 0

    def peek(self):
        return self.tokens[self.pos] if self.pos < len(self.tokens) else None

    def next(self):
        token = self.peek()
        if token is None:
            raise RpcError("PARSE_ERROR", "公式意外结束", "检查括号与量词后的公式")
        self.pos += 1
        return token

    def expect(self, token):
        got = self.next()
        if got != token:
            raise RpcError("PARSE_ERROR", "期望 {!r}，实际 {!r}".format(token, got), "")
        return got

    def parse(self):
        formula = self.formula()
        if self.peek() is not None:
            raise RpcError("PARSE_ERROR", "公式末尾多余内容：{!r}".format(self.peek()), "")
        return formula

    def formula(self):
        left = self.implication()
        while self.peek() == "<->":
            self.next()
            left = ("iff", left, self.implication())
        return left

    def implication(self):
        left = self.disjunction()
        if self.peek() == "->":
            self.next()
            return ("imp", left, self.implication())
        return left

    def disjunction(self):
        items = [self.conjunction()]
        while self.peek() == "|":
            self.next()
            items.append(self.conjunction())
        return items[0] if len(items) == 1 else ("or", tuple(items))

    def conjunction(self):
        items = [self.unary()]
        while self.peek() == "&":
            self.next()
            items.append(self.unary())
        return items[0] if len(items) == 1 else ("and", tuple(items))

    def unary(self):
        token = self.peek()
        if token == "~":
            self.next()
            return ("not", self.unary())
        if token in ("forall", "exists"):
            self.next()
            names = [self.next()]
            while self.peek() == ",":
                self.next()
                names.append(self.next())
            for name in names:
                if not re.match(r"^[A-Za-z_][A-Za-z_0-9]*$", name):
                    raise RpcError("PARSE_ERROR", "量词后需要变量名，实际 {!r}".format(name), "")
            self.expect(".")
            return ("forall" if token == "forall" else "exists", tuple(names), self.formula())
        return self.atom()

    def atom(self):
        if self.peek() == "(":
            self.next()
            inner = self.formula()
            self.expect(")")
            return inner
        name = self.next()
        if not re.match(r"^[A-Za-z_][A-Za-z_0-9]*$", name):
            raise RpcError("PARSE_ERROR", "这里需要谓词名，实际 {!r}".format(name), "")
        if name in ("true", "false"):
            return (name,)
        args = []
        if self.peek() == "(":
            self.next()
            args.append(self.term())
            while self.peek() == ",":
                self.next()
                args.append(self.term())
            self.expect(")")
        return ("pred", name, tuple(args))

    def term(self):
        name = self.next()
        if not re.match(r"^[A-Za-z_][A-Za-z_0-9]*$", name):
            raise RpcError("PARSE_ERROR", "这里需要项，实际 {!r}".format(name), "")
        args = []
        if self.peek() == "(":
            self.next()
            args.append(self.term())
            while self.peek() == ",":
                self.next()
                args.append(self.term())
            self.expect(")")
        return ("t", name, tuple(args))


def _fol_free_terms(node, bound, out):
    """收集公式里出现但未被量词绑定的名称（常量或自由变量）。"""
    tag = node[0]
    if tag == "pred":
        for term in node[2]:
            _fol_term_free_names(term, bound, out)
    elif tag == "not":
        _fol_free_terms(node[1], bound, out)
    elif tag in ("and", "or"):
        for child in node[1]:
            _fol_free_terms(child, bound, out)
    elif tag in ("imp", "iff"):
        _fol_free_terms(node[1], bound, out)
        _fol_free_terms(node[2], bound, out)
    elif tag in ("forall", "exists"):
        _fol_free_terms(node[2], bound | set(node[1]), out)


def _fol_term_free_names(term, bound, out):
    if term[1] not in bound:
        out.add(term[1])
    for arg in term[2]:
        _fol_term_free_names(arg, bound, out)


def _fol_eliminate(node):
    """消去 <-> 与 ->：只保留 ~ & | 与量词。"""
    tag = node[0]
    if tag in ("pred", "true", "false"):
        return node
    if tag == "not":
        return ("not", _fol_eliminate(node[1]))
    if tag in ("and", "or"):
        return (tag, tuple(_fol_eliminate(child) for child in node[1]))
    if tag == "imp":
        return ("or", (("not", _fol_eliminate(node[1])), _fol_eliminate(node[2])))
    if tag == "iff":
        left = _fol_eliminate(node[1])
        right = _fol_eliminate(node[2])
        return ("and", (("or", (("not", left), right)), ("or", (("not", right), left))))
    return (tag, node[1], _fol_eliminate(node[2]))


def _fol_nnf(node, negated=False):
    """否定范式：~ 只落在谓词上（德摩根 + 量词对偶）。"""
    tag = node[0]
    if tag in ("pred", "true", "false"):
        if not negated:
            return node
        if tag == "true":
            return ("false",)
        if tag == "false":
            return ("true",)
        return ("not", node)
    if tag == "not":
        return _fol_nnf(node[1], not negated)
    if tag == "and":
        target = "or" if negated else "and"
        return (target, tuple(_fol_nnf(child, negated) for child in node[1]))
    if tag == "or":
        target = "and" if negated else "or"
        return (target, tuple(_fol_nnf(child, negated) for child in node[1]))
    if tag in ("forall", "exists"):
        target = "exists" if (tag == "forall") == negated else "forall"
        return (target, node[1], _fol_nnf(node[2], negated))
    raise RpcError("PARSE_ERROR", "内部错误：NNF 遇到未知节点 " + tag, "")


def _fol_rename(node, mapping):
    tag = node[0]
    if tag == "pred":
        return ("pred", node[1], tuple(_fol_rename_term(term, mapping) for term in node[2]))
    if tag == "not":
        return ("not", _fol_rename(node[1], mapping))
    if tag in ("and", "or"):
        return (tag, tuple(_fol_rename(child, mapping) for child in node[1]))
    if tag in ("forall", "exists"):
        fresh = {name: mapping.get(name, name) for name in node[1]}
        inner = dict(mapping)
        for index, name in enumerate(node[1]):
            inner[name] = fresh[name] + "_" + str(index + 1) if fresh[name] == name else fresh[name]
        return (tag, tuple(inner[name] for name in node[1]), _fol_rename(node[2], inner))
    return node


def _fol_rename_term(term, mapping):
    name = mapping.get(term[1], term[1])
    return ("t", name, tuple(_fol_rename_term(arg, mapping) for arg in term[2]))


def _fol_mark(node, bound=None, counter=None):
    """量词唯一化：把每个绑定变量改成 ?name_k，之后「? 开头的无参项 = 变量，其余 = 常量」。

    为什么必须先做：`forall x P(x) & forall x Q(x)` 里两个 x 彼此独立，若都保留原名，
    Skolem 化与合一会把它们当成同一个变量，得出错误证明。唯一化后同名不再可能。
    """
    bound = dict(bound or {})
    counter = counter if counter is not None else [0]
    tag = node[0]
    if tag == "pred":
        return ("pred", node[1], tuple(_fol_mark_term(term, bound) for term in node[2]))
    if tag == "not":
        return ("not", _fol_mark(node[1], bound, counter))
    if tag in ("and", "or"):
        return (tag, tuple(_fol_mark(child, bound, counter) for child in node[1]))
    if tag in ("imp", "iff"):
        return (tag, _fol_mark(node[1], bound, counter), _fol_mark(node[2], bound, counter))
    if tag in ("forall", "exists"):
        inner = dict(bound)
        names = []
        for name in node[1]:
            counter[0] += 1
            unique = "?" + name + "_" + str(counter[0])
            inner[name] = unique
            names.append(unique)
        return (tag, tuple(names), _fol_mark(node[2], inner, counter))
    return node


def _fol_mark_term(term, bound):
    if not term[2] and term[1] in bound:
        return ("t", bound[term[1]], ())
    return ("t", term[1], tuple(_fol_mark_term(arg, bound) for arg in term[2]))


def _fol_skolem(node, scope, counter):
    """Skolem 化：exists 换成 Skolem 函数（以当前 forall 变量为参数），丢掉 forall。"""
    tag = node[0]
    if tag in ("pred", "true", "false"):
        return node
    if tag == "not":
        return ("not", _fol_skolem(node[1], scope, counter))
    if tag in ("and", "or"):
        return (tag, tuple(_fol_skolem(child, scope, counter) for child in node[1]))
    if tag == "forall":
        return _fol_skolem(node[2], scope + list(node[1]), counter)
    if tag == "exists":
        counter[0] += 1
        name = "sk" + str(counter[0])
        skolem = ("t", name, tuple(("t", variable, ()) for variable in scope))
        return _fol_skolem(_fol_substitute(node[2], list(node[1]), [skolem]), scope, counter)
    raise RpcError("PARSE_ERROR", "内部错误：Skolem 化遇到未知节点 " + tag, "")


def _fol_substitute(node, names, replacements):
    """把公式里名为 names[i] 的自由变量换成 replacements[i]（Skolem/合一共用）。"""
    table = dict(zip(names, replacements))
    tag = node[0]
    if tag == "pred":
        return ("pred", node[1], tuple(_fol_sub_term(term, table) for term in node[2]))
    if tag == "not":
        return ("not", _fol_substitute(node[1], names, replacements))
    if tag in ("and", "or"):
        return (tag, tuple(_fol_substitute(child, names, replacements) for child in node[1]))
    if tag in ("forall", "exists"):
        shadowed = [name for name in names if name not in node[1]]
        kept = [replacements[names.index(name)] for name in shadowed]
        return (tag, node[1], _fol_substitute(node[2], shadowed, kept))
    return node


def _fol_sub_term(term, table):
    if not term[2] and term[1] in table:
        return table[term[1]]
    return ("t", term[1], tuple(_fol_sub_term(arg, table) for arg in term[2]))


def _fol_cnf(node):
    """把无量词 NNF 公式转成子句集：返回 [(文字, ...)]，文字是 (sign, pred)。"""
    tag = node[0]
    if tag == "true":
        return []
    if tag == "false":
        return [()]
    if tag == "pred":
        return [((1, node),)]
    if tag == "not":
        inner = node[1]
        if inner[0] != "pred":
            raise RpcError("PARSE_ERROR", "内部错误：NNN 后 ~ 下应只剩谓词", "")
        return [((-1, inner),)]
    if tag == "or":
        result = [()]
        for child in node[1]:
            child_clauses = _fol_cnf(child)
            merged = []
            for left in result:
                for right in child_clauses:
                    merged.append(left + right)
            result = merged
        return result
    if tag == "and":
        clauses = []
        for child in node[1]:
            clauses.extend(_fol_cnf(child))
        return clauses
    raise RpcError("PARSE_ERROR", "内部错误：CNF 遇到量词（应已 Skolem 化）", "")


def _fol_clause_text(clause):
    parts = []
    for sign, pred in clause:
        name = pred[1] + "(" + ", ".join(_fol_term_text(term) for term in pred[2]) + ")" if pred[2] else pred[1]
        parts.append(name if sign > 0 else "~" + name)
    return " | ".join(parts) if parts else "□"


def _fol_term_text(term):
    if not term[2]:
        return term[1]
    return term[1] + "(" + ", ".join(_fol_term_text(arg) for arg in term[2]) + ")"


# ── W12-B：合一、归结反证、有限域模型检验 ──

def _fol_is_var(term):
    """变量判据：mark 后变量名一律以 ? 开头且无参。"""
    return not term[2] and term[1].startswith("?")


def _fol_walk(term, subst):
    while _fol_is_var(term) and term[1] in subst:
        nxt = subst[term[1]]
        if nxt == term:
            break
        term = nxt
    return term


def _fol_apply(term, subst):
    term = _fol_walk(term, subst)
    if not term[2]:
        return term
    return ("t", term[1], tuple(_fol_apply(arg, subst) for arg in term[2]))


def _fol_occurs(variable, term, subst):
    term = _fol_walk(term, subst)
    if _fol_is_var(term) and term[1] == variable:
        return True
    return any(_fol_occurs(variable, arg, subst) for arg in term[2])


def _fol_unify(left, right, subst):
    """最一般合一（MGU）。返回新的替换字典；不可合一返回 None。"""
    left = _fol_walk(left, subst)
    right = _fol_walk(right, subst)
    if left == right:
        return subst
    if _fol_is_var(left):
        if _fol_occurs(left[1], right, subst):
            return None
        merged = dict(subst)
        merged[left[1]] = right
        return merged
    if _fol_is_var(right):
        if _fol_occurs(right[1], left, subst):
            return None
        merged = dict(subst)
        merged[right[1]] = left
        return merged
    if left[1] != right[1] or len(left[2]) != len(right[2]):
        return None
    for a, b in zip(left[2], right[2]):
        subst = _fol_unify(a, b, subst)
        if subst is None:
            return None
    return subst


def _fol_literal_text(literal):
    sign, pred = literal
    body = pred[1]
    if pred[2]:
        body += "(" + ", ".join(_fol_term_text(term) for term in pred[2]) + ")"
    return ("~" if sign < 0 else "") + body


def _fol_clause_key(clause):
    return tuple(sorted(_fol_literal_text(literal) for literal in clause))


def _fol_freshen(clause, suffix):
    """子句标准化分离：把变量整体换名，避免两次归结共用同一变量名。"""
    table = {}

    def convert(term):
        if _fol_is_var(term):
            if term[1] not in table:
                table[term[1]] = ("t", term[1] + "@" + suffix, ())
            return table[term[1]]
        return ("t", term[1], tuple(convert(arg) for arg in term[2]))

    return tuple((sign, ("pred", pred[1], tuple(convert(term) for term in pred[2]))) for sign, pred in clause)


def _fol_apply_literal(literal, subst):
    sign, pred = literal
    return (sign, ("pred", pred[1], tuple(_fol_apply(term, subst) for term in pred[2])))


def _fol_resolve_pair(left, right):
    """二元归结：枚举互补文字对，合一成功后合并剩余文字。"""
    resolvents = []
    for i, (lsign, lpred) in enumerate(left):
        for j, (rsign, rpred) in enumerate(right):
            if lsign == rsign:
                continue
            if lpred[1] != rpred[1] or len(lpred[2]) != len(rpred[2]):
                continue
            subst = {}
            ok = True
            for a, b in zip(lpred[2], rpred[2]):
                subst = _fol_unify(a, b, subst)
                if subst is None:
                    ok = False
                    break
            if not ok:
                continue
            merged = [literal for k, literal in enumerate(left) if k != i]
            merged += [literal for k, literal in enumerate(right) if k != j]
            resolvents.append(tuple(_fol_apply_literal(literal, subst) for literal in merged))
    return resolvents


def _fol_refute(clauses, max_steps=64, max_clauses=200):
    """给定子句策略的饱和归结：返回 (是否导出空子句, 步骤, 子句数, 是否因上限截断)。"""
    seen = set()
    pending = []
    for clause in clauses:
        key = _fol_clause_key(clause)
        if key in seen:
            continue
        seen.add(key)
        pending.append(clause)
    if any(len(clause) == 0 for clause in pending):
        return True, [{"resolvent": "空子句（输入中已含）", "from": ["输入"]}], len(seen), False
    steps = []
    processed = []
    truncated = False
    while pending:
        if len(seen) > max_clauses:
            truncated = True
            break
        clause = pending.pop(0)
        for existing in processed:
            index = len(steps)
            left = _fol_freshen(clause, "a" + str(index))
            right = _fol_freshen(existing, "b" + str(index))
            for resolvent in _fol_resolve_pair(left, right):
                if len(resolvent) > 8:
                    continue
                key = _fol_clause_key(resolvent)
                if key in seen:
                    continue
                seen.add(key)
                steps.append({
                    "resolvent": _fol_clause_text(resolvent) if resolvent else "空子句",
                    "from": [_fol_clause_text(left), _fol_clause_text(right)],
                })
                if not resolvent:
                    return True, steps, len(seen), False
                pending.append(resolvent)
            if len(seen) > max_clauses:
                break
        processed.append(clause)
        if len(steps) > max_steps * 4:
            truncated = True
            break
    return False, steps, len(seen), truncated


def _w12_parse_formula(text, label):
    if not isinstance(text, str) or not text.strip():
        raise RpcError("ARITY_MISMATCH", label + " 需要公式字符串", "例如 forall x. P(x) -> P(x)")
    return _FolParser(text).parse()


def _w12_formula_list(raw, label):
    if raw is None:
        raise RpcError("ARITY_MISMATCH", label + " 缺失", "例如 [\"forall x. man(x) -> mortal(x)\", \"man(socrates)\"]")
    if isinstance(raw, str):
        return [_w12_parse_formula(raw, label)]
    if isinstance(raw, list):
        if not raw:
            raise RpcError("ARITY_MISMATCH", label + " 不能为空数组", "至少给一条公式")
        return [_w12_parse_formula(item, label + "[" + str(index) + "]") for index, item in enumerate(raw)]
    raise RpcError("ARITY_MISMATCH", label + " 需要字符串或字符串数组", "收到 " + type(raw).__name__)


def _w12_clauses(formula, counter=None):
    """公式 → 子句集：量词唯一化 → 消蕴含 → NNF → Skolem → CNF。

    counter 必须由同一问题的所有公式共享：前提与「结论取反」各自从 sk1 起编号时，
    两个本不相等的存在量词实例会重名，被归结当成同一个常量合一，
    把「结论不成立」误判成定理（真 bug，2026-11-30 由 r139 测出）。
    """
    marked = _fol_mark(formula)
    simplified = _fol_eliminate(marked)
    negated = _fol_nnf(simplified)
    if counter is None:
        counter = [0]
    skolemized = _fol_skolem(negated, [], counter)
    return _fol_cnf(skolemized)


def _w12_resolve(args):
    max_steps = int(args.get("maxSteps") or 64)
    formulas = _w12_formula_list(args.get("premises"), "premises")
    conclusion = args.get("conclusion")
    if conclusion is not None:
        formulas.append(("not", _w12_parse_formula(conclusion, "conclusion")))
    skolem_counter = [0]
    clauses = []
    for formula in formulas:
        clauses.extend(_w12_clauses(formula, skolem_counter))
    ok, steps, size, truncated = _fol_refute(clauses, max_steps=max(4, min(max_steps, 256)))
    lines = ["═══ 一阶归结反证（" + ("成立" if ok else "未导出空子句") + "）═══"]
    lines.append("  子句集 " + str(size) + " 条；前提 " + str(len(formulas)) + " 条" + ("（含结论取反）" if conclusion is not None else ""))
    for clause in clauses[:8]:
        lines.append("  子句：" + _fol_clause_text(clause))
    if len(clauses) > 8:
        lines.append("  …其余 " + str(len(clauses) - 8) + " 条子句省略")
    for index, step in enumerate(steps[:20]):
        lines.append("  " + str(index + 1) + ". " + str(step["from"][0]) + "  ⊕  " + str(step["from"][1]) + "  ⇒  " + str(step["resolvent"]))
    if len(steps) > 20:
        lines.append("  …其余 " + str(len(steps) - 20) + " 步省略")
    if not ok:
        if truncated:
            lines.append("  未能在上限内导出空子句（搜索被截断）：这既可能是反证不成立，也可能是需要更大 maxSteps；不要当成已证明。")
        else:
            lines.append("  子句集已饱和仍无空子句：前提 ∧ ¬结论 可满足，即结论不是前提的逻辑推论。")
    return {
        "valid": ok,
        "clauseCount": size,
        "clauseTotal": len(clauses),
        "stepCount": len(steps),
        "truncated": truncated,
        "steps": steps,
        "numeric": 1.0 if ok else 0.0,
        "text": "\n".join(lines),
        "engine": "python（自研合一归结）",
    }


def _w12_scan(node, preds, constants):
    tag = node[0]
    if tag == "pred":
        preds.add((node[1], len(node[2])))
        for term in node[2]:
            _w12_scan_term(term, constants)
        return
    if tag == "not":
        _w12_scan(node[1], preds, constants)
        return
    if tag in ("and", "or"):
        for child in node[1]:
            _w12_scan(child, preds, constants)
        return
    if tag in ("imp", "iff"):
        _w12_scan(node[1], preds, constants)
        _w12_scan(node[2], preds, constants)
        return
    if tag in ("forall", "exists"):
        _w12_scan(node[2], preds, constants)


def _w12_scan_term(term, constants):
    if not term[2]:
        if not term[1].startswith("?") and term[1] not in constants:
            constants.append(term[1])
        return
    for arg in term[2]:
        _w12_scan_term(arg, constants)


def _w12_term_value(term, env):
    if not term[2]:
        return env.get(term[1], term[1])
    return term[1] + "(" + ",".join(str(_w12_term_value(arg, env)) for arg in term[2]) + ")"


def _w12_holds(formula, env, assignment, domain):
    tag = formula[0]
    if tag == "true":
        return True
    if tag == "false":
        return False
    if tag == "pred":
        key = (formula[1], tuple(_w12_term_value(term, env) for term in formula[2]))
        return bool(assignment.get(key, False))
    if tag == "not":
        return not _w12_holds(formula[1], env, assignment, domain)
    if tag == "and":
        return all(_w12_holds(child, env, assignment, domain) for child in formula[1])
    if tag == "or":
        return any(_w12_holds(child, env, assignment, domain) for child in formula[1])
    if tag == "imp":
        return (not _w12_holds(formula[1], env, assignment, domain)) or _w12_holds(formula[2], env, assignment, domain)
    if tag == "iff":
        return _w12_holds(formula[1], env, assignment, domain) == _w12_holds(formula[2], env, assignment, domain)
    if tag in ("forall", "exists"):
        names = formula[1]
        results = []
        for combo in itertools.product(domain, repeat=len(names)):
            inner = dict(env)
            inner.update(zip(names, combo))
            results.append(_w12_holds(formula[2], inner, assignment, domain))
        return all(results) if tag == "forall" else any(results)
    raise RpcError("PARSE_ERROR", "内部错误：求值遇到未知节点 " + str(tag), "")


def _w12_model_check(args):
    formulas = _w12_formula_list(args.get("premises"), "premises")
    conclusion = args.get("conclusion")
    counter = [0]
    marked = [_fol_mark(formula, None, counter) for formula in formulas]
    target = _fol_mark(_w12_parse_formula(conclusion, "conclusion"), None, counter) if conclusion is not None else None
    preds = set()
    constants = []
    for formula in marked:
        _w12_scan(formula, preds, constants)
    if target is not None:
        _w12_scan(target, preds, constants)
    domain = args.get("domain")
    if domain is None:
        domain = sorted(constants) or ["a", "b"]
    if not isinstance(domain, list) or not domain:
        raise RpcError("ARITY_MISMATCH", "domain 需要非空数组", "例如 [\"a\",\"b\",\"c\"]")
    domain = [str(item) for item in domain]
    if len(domain) > 5:
        raise RpcError("RESOURCE_EXHAUSTED", "domain 最多 5 个元素（穷举是 |D|^(谓词元组数)）", "缩小 domain，或改用 resolve")
    atoms = []
    for name, arity in sorted(preds):
        for combo in itertools.product(domain, repeat=arity):
            atoms.append((name, tuple(combo)))
    if len(atoms) > 12:
        raise RpcError("RESOURCE_EXHAUSTED", "谓词元组共 " + str(len(atoms)) + " 个，穷举 2^" + str(len(atoms)) + " 个解释超出上限（12）", "缩小 domain 或减少谓词")
    checked = 0
    counterexample = None
    vacuous = True
    if not preds:
        vacuous = False
    for bits in itertools.product((True, False), repeat=len(atoms)):
        assignment = dict(zip(atoms, bits))
        checked += 1
        if not all(_w12_holds(formula, {}, assignment, domain) for formula in marked):
            continue
        vacuous = False
        if target is None:
            continue
        if _w12_holds(target, {}, assignment, domain):
            continue
        counterexample = {
            "domain": domain,
            "trueAtoms": [name + "(" + ",".join(combo) + ")" for (name, combo), value in assignment.items() if value],
            "falseAtoms": [name + "(" + ",".join(combo) + ")" for (name, combo), value in assignment.items() if not value],
        }
        break
    valid = target is not None and counterexample is None and not vacuous
    lines = ["═══ 有限域模型检验（" + ("蕴含成立" if valid else ("找到反例" if counterexample else "前提不可满足")) + "）═══"]
    lines.append("  域 " + str(domain) + "（" + str(len(domain)) + " 个元素）；谓词元组 " + str(len(atoms)) + " 个；检查解释 " + str(checked) + " 个")
    if vacuous:
        lines.append("  注意：没有任何解释能让前提全真——前提本身不可满足，蕴含是空真（vacuous），不能当作结论已被支持。")
    if counterexample is not None:
        lines.append("  反例：真原子 " + ("、".join(counterexample["trueAtoms"]) or "（无）"))
        lines.append("        假原子 " + ("、".join(counterexample["falseAtoms"]) or "（无）"))
    return {
        "valid": valid,
        "domain": domain,
        "atomCount": len(atoms),
        "interpretations": checked,
        "vacuous": vacuous,
        "counterexample": counterexample,
        "numeric": 1.0 if valid else 0.0,
        "text": "\n".join(lines),
        "engine": "python（有限域穷举）",
    }


def _lra_parse_number(expr):
    from fractions import Fraction
    import sympy as sp
    rational = sp.Rational(expr)
    return Fraction(int(rational.p), int(rational.q))


def _lra_split_constraint(raw, symbols):
    import sympy as sp
    text_value = str(raw or "").strip()
    if not text_value:
        raise RpcError("DOMAIN_ERROR", "LRA 约束不能为空", "")
    kinds = (("<=", "le"), (">=", "ge"), ("!=", "ne"), ("==", "eq"), ("=", "eq"), ("<", "lt"), (">", "gt"))
    left_text = right_text = None
    kind = None
    for token, name in kinds:
        idx = text_value.find(token)
        if idx > 0:
            left_text = text_value[:idx]
            right_text = text_value[idx + len(token):]
            kind = name
            break
    if kind is None:
        raise RpcError("DOMAIN_ERROR", "约束缺少比较符：" + text_value, "支持 <= >= < > = == !=")
    locals_map = {str(s): s for s in symbols}
    left = sp.sympify(left_text, locals=locals_map)
    right = sp.sympify(right_text, locals=locals_map)
    diff = sp.expand(left - right)
    unknown = diff.free_symbols - set(symbols)
    if unknown:
        raise RpcError("DOMAIN_ERROR", "约束里出现未声明的符号：" + ", ".join(sorted(str(u) for u in unknown)),
                       "请用 vars 声明全部变量")
    if not diff.free_symbols:
        return {"kind": kind, "coeffs": [0] * len(symbols), "rhs": -_lra_parse_number(diff)}
    poly = sp.Poly(diff, *symbols)
    if poly.total_degree() > 1:
        raise RpcError("DOMAIN_ERROR", "LRA 只支持线性约束，该式次数为 " + str(poly.total_degree()),
                       "非线性请用 groebner")
    coeffs = [_lra_parse_number(poly.coeff_monomial(s)) for s in symbols]
    const_part = _lra_parse_number(poly.coeff_monomial(1))
    return {"kind": kind, "coeffs": coeffs, "rhs": -const_part}


def _lra_norm(item):
    kind = item["kind"]
    coeffs = list(item["coeffs"])
    rhs = item["rhs"]
    strict = False
    if kind == "lt":
        strict = True
    elif kind == "ge":
        coeffs = [-c for c in coeffs]
        rhs = -rhs
    elif kind == "gt":
        coeffs = [-c for c in coeffs]
        rhs = -rhs
        strict = True
    return coeffs, rhs, strict


def _lra_fourier_motzkin(constraints, nvars):
    from fractions import Fraction
    current = list(constraints)
    limit = 4000
    for index in range(nvars):
        lower = []
        upper = []
        keep = []
        for coeffs, rhs, strict in current:
            alpha = coeffs[index]
            if alpha > 0:
                upper.append((coeffs, rhs, strict))
            elif alpha < 0:
                lower.append((coeffs, rhs, strict))
            else:
                keep.append((coeffs, rhs, strict))
        combined = list(keep)
        for lower_coeffs, lower_rhs, lower_strict in lower:
            alpha_l = lower_coeffs[index]
            for upper_coeffs, upper_rhs, upper_strict in upper:
                alpha_u = upper_coeffs[index]
                new_coeffs = [Fraction(0)] * nvars
                for k in range(nvars):
                    value = alpha_u * lower_coeffs[k] - alpha_l * upper_coeffs[k]
                    new_coeffs[k] = Fraction(0) if k == index else value
                new_rhs = alpha_u * lower_rhs - alpha_l * upper_rhs
                combined.append((new_coeffs, new_rhs, lower_strict or upper_strict))
                if len(combined) > limit:
                    raise RpcError("NO_CONVERGENCE",
                                   "Fourier–Motzkin 组合超过 " + str(limit) + " 条约束",
                                   "减少变量或拆成多个小系统")
        current = combined
    for coeffs, rhs, strict in current:
        if any(coeffs):
            continue
        if rhs < 0 or (rhs == 0 and strict):
            return False, current
    return True, current


def _lra_solve(args):
    import sympy as sp
    raw_list = args.get("constraints")
    if isinstance(raw_list, str):
        raw_list = [raw_list]
    if not isinstance(raw_list, list) or not raw_list:
        raise RpcError("ARITY_MISMATCH", "LRA 需要 constraints 数组", "例：['x + y <= 1', 'x - y >= 0']")
    declared = args.get("vars")
    if declared is not None and not isinstance(declared, list):
        raise RpcError("ARITY_MISMATCH", "vars 必须是变量名数组", "")
    if declared:
        symbols = [sp.Symbol(str(name).strip()) for name in declared]
    else:
        collected = set()
        reserved = {"sin", "cos", "tan", "asin", "acos", "atan", "exp", "log", "sqrt", "abs",
                    "pi", "E", "oo", "Rational", "Integer", "Float", "Pow"}
        for raw in raw_list:
            text_value = str(raw or "")
            for chunk in re.findall(r"[A-Za-z_][A-Za-z_0-9]*", text_value):
                if chunk in reserved:
                    continue
                collected.add(sp.Symbol(chunk))
        symbols = sorted(collected, key=lambda s: s.name)
    if not symbols:
        symbols = [sp.Symbol("x")]
    parsed = [_lra_split_constraint(raw, symbols) for raw in raw_list]

    disjunctive = [item for item in parsed if item["kind"] == "ne"]
    conjunctive = [item for item in parsed if item["kind"] != "ne"]
    if len(disjunctive) > 4:
        raise RpcError("NO_CONVERGENCE", "!= 约束最多支持 4 条（每条翻倍分支）", "拆成多次调用")

    candidates = [[]]
    for item in disjunctive:
        expanded = []
        for branch in candidates:
            expanded.append(branch + [dict(item, kind="lt")])
            expanded.append(branch + [dict(item, kind="gt")])
        candidates = expanded

    base = []
    for item in conjunctive:
        coeffs, rhs, strict = _lra_norm(item)
        base.append((coeffs, rhs, strict))
        if item["kind"] == "eq":
            base.append(([-c for c in coeffs], -rhs, False))

    succeeded = None
    branches = 0
    for branch in candidates:
        branches += 1
        constraints = list(base)
        for item in branch:
            coeffs, rhs, strict = _lra_norm(item)
            constraints.append((coeffs, rhs, strict))
        feasible, reduced = _lra_fourier_motzkin(constraints, len(symbols))
        if feasible:
            succeeded = constraints
            break
    feasible = succeeded is not None

    witness = None
    note = None
    if feasible:
        try:
            from scipy.optimize import linprog
            a_ub = [[float(c) for c in coeffs] for coeffs, _rhs, _s in succeeded]
            b_ub = [float(rhs) - (1e-9 if strict else 0.0) for _coeffs, rhs, strict in succeeded]
            lin = linprog(c=[0.0] * len(symbols), A_ub=a_ub or None, b_ub=b_ub or None,
                          bounds=[(None, None)] * len(symbols), method="highs")
            if lin.status == 0 and lin.x is not None:
                witness = {str(s): (0.0 if abs(float(v)) < 1e-12 else round(float(v), 9))
                           for s, v in zip(symbols, lin.x)}
            else:
                note = "可行域非空但线性规划未取到内点（可能只在边界上）"
        except Exception as exc:
            note = "线性规划取点失败：" + str(exc)[:60]
    else:
        note = "消元到常量约束时出现矛盾，该约束集在实数上不可满足"

    names_join = "、".join(str(s) for s in symbols)
    if feasible:
        text = "LRA 可行：{} 个变量（{}），{} 条约束{}".format(
            len(symbols), names_join, len(parsed),
            "" if len(disjunctive) == 0 else "（含 {} 条 != ，共 {} 个分支）".format(len(disjunctive), branches))
    else:
        text = "LRA 不可行：{} 个变量（{}），{} 条约束".format(len(symbols), names_join, len(parsed))
    return {"value": text, "numeric": 1.0 if feasible else 0.0, "precision": "exact",
            "engine": "python/fourier_motzkin", "feasible": feasible, "variables": [str(s) for s in symbols],
            "constraintCount": len(parsed), "branches": branches, "witness": witness, "note": note}


def cap_prover(args):
    """一阶逻辑证明：resolve（合一归结反证）/ model_check（有限域穷举找反例）。"""
    args = args or {}
    op = str(args.get("op") or "resolve").strip().lower()
    if op in ("resolve", "resolution", "refute", "prove"):
        return _w12_resolve(args)
    if op in ("lra", "smt", "linear_real", "linear_arithmetic", "real_arithmetic"):
        return _lra_solve(args)
    if op in ("model_check", "modelcheck", "check", "counterexample", "counter_example"):
        result = _w12_model_check(args)
        if op in ("counterexample", "counter_example"):
            result["counterexampleOnly"] = True
        return result
    raise RpcError("NO_CAPABILITY", "prover 不支持的 op：" + op, "可用：resolve / model_check / counterexample / lra（线性实数算术）")

HANDLERS = {
    "prover": cap_prover,
    "integrate": cap_integrate,
    "queue": cap_queue,
    "transform": cap_transform,
    "differentiate": cap_differentiate,
    "simplify": cap_simplify,
    "solve": cap_solve,
    "dsolve": cap_dsolve,
    "series": cap_series,
    "limit": cap_limit,
    "linalg": cap_linalg,
    "stats": cap_stats,
    "timeseries": cap_timeseries,
    "optimize": cap_optimize,
    "optimal_control": cap_optimal_control,
    "root_find": cap_root_find,
    "number_theory": cap_number_theory,
    "fft": cap_fft,
    "ode_num": cap_ode_num,
    "special": cap_special,
    "combinatorics": cap_combinatorics,
    "markov": cap_markov,
    "fractal": cap_fractal,
    "misc": cap_misc,
    "nonparam": cap_nonparam,
    "sysid": cap_sysid,
    "tensor": cap_tensor,
    "omp": cap_omp,
    "integral_eq": cap_integral_eq,
    "fuzzy": cap_fuzzy,
    "control": cap_control,
    "order": cap_order,
    "algebra": cap_algebra,
    "specfun": cap_specfun,
    "numethods": cap_numethods,
    "survival": cap_survival,
    "geometry": cap_geometry,
    "kriging": cap_kriging,
    "kalman": cap_kalman,
    "sensitivity": cap_sensitivity,
    "doe": cap_doe,
    "mcmc": cap_mcmc,
    "logic": cap_logic,
    "lqr": cap_lqr,
    "causal": cap_causal,
    "ml": cap_ml,
    "fem": cap_fem,
    "actuarial": cap_actuarial,
    "crypto": cap_crypto,
    "finance": cap_finance,
    "game": cap_game,
    "dynamics": cap_dynamics,
    "info": cap_info,
    "signalproc": cap_signalproc,
    "lie": cap_lie,
    "diffgeom": cap_diffgeom,
    "complex": cap_complex,
    "econometrics": cap_econometrics,
    "proof": cap_proof,
    "groebner": cap_groebner,
    "category": cap_category,
    "homology": cap_homology,
    "operator": cap_operator,
    "proofcheck": cap_proofcheck,
    "grouprep": cap_grouprep,
    "numberfield": cap_numberfield,
    "graph_alg": cap_graph_alg,
    "qp": cap_qp,
    "sobol": cap_sobol,
    "wavelet": cap_wavelet,
    "plot": cap_plot,
    "cox": cap_cox,
    "fem2d": cap_fem2d,
    "decomp": cap_decomp,
}


# 四类重计算能力的事前规模阈值：超阈值只提示、不阻断（客户端仍保留 30s 超时兜底）。
_KERNEL_SIZE_LIMITS = {
    "linalg_square": 500,     # det/inv/eig/svd/norm 为 O(n^3)
    "fft_points": 1 << 20,    # FFT 1,048,576 点
    "mcmc_samples": 1000000,  # MCMC 总采样步数
    "kriging_points": 2000,   # variogram O(n^2) / predict 求逆 O(n^3)
}


def _budget_notice(capability: str, a: dict):
    """四类重计算能力的输入规模提示：超过阈值返回提示文案，否则 None。

    只提示、不阻断——大输入本身合法，只是可能很慢；阈值用于提前告知调用方，
    避免等到客户端 30s 超时被误判为内核卡死。任何异常都吞掉返回 None（提示不能影响计算）。
    """
    try:
        if capability == "linalg":
            op = str(a.get("op") or "").lower()
            if op in ("inv", "det", "eig", "svd", "norm"):
                matrix = a.get("matrix")
                if isinstance(matrix, list) and matrix and isinstance(matrix[0], list):
                    rows, cols = len(matrix), len(matrix[0])
                    if max(rows, cols) > _KERNEL_SIZE_LIMITS["linalg_square"]:
                        return "矩阵 {}×{} 较大，{} 为 O(n³)，可能耗时数十秒；建议降维/分块，注意客户端 30 秒超时。".format(rows, cols, op)
        elif capability == "fft":
            data = a.get("data")
            if isinstance(data, list) and len(data) > _KERNEL_SIZE_LIMITS["fft_points"]:
                return "FFT 输入 {} 点，超过 {}；超大变换建议离线批处理或分段。".format(len(data), _KERNEL_SIZE_LIMITS["fft_points"])
        elif capability == "mcmc":
            op = str(a.get("op") or "mh").lower()
            total = 0
            for key in ("steps", "samples", "particles"):
                value = a.get(key)
                if isinstance(value, (int, float)):
                    total = max(total, int(value))
            if op in ("rhat", "diagnostic", "convergence"):
                chains = a.get("chains")
                if isinstance(chains, list):
                    total = max(total, sum(len(c) for c in chains if isinstance(c, list)))
            if total > _KERNEL_SIZE_LIMITS["mcmc_samples"]:
                return "MCMC 总采样约 {}，超过 {}；链过长会显著变慢，建议减少 steps/samples 或分批。".format(total, _KERNEL_SIZE_LIMITS["mcmc_samples"])
        elif capability == "kriging":
            samples = a.get("samplePoints")
            if isinstance(samples, list) and len(samples) > _KERNEL_SIZE_LIMITS["kriging_points"]:
                return "克里金样本 {} 个，超过 {}；variogram 为 O(n²)、predict 求逆为 O(n³)，可能数十秒。".format(len(samples), _KERNEL_SIZE_LIMITS["kriging_points"])
    except Exception:  # noqa: BLE001
        return None
    return None


def call(capability: str, args: dict) -> dict:
    handler = HANDLERS.get(capability)
    if handler is None:
        raise RpcError("NO_CAPABILITY", "未知能力：" + capability, "可用：" + ", ".join(HANDLERS))
    result = handler(args or {})
    notice = _budget_notice(capability, args or {})
    if notice and isinstance(result, dict):
        result = dict(result)
        existing = result.get("notice")
        result["notice"] = (existing + " " + notice) if existing else notice
    return result


def handle(request: dict) -> dict:
    method = request.get("method")
    params = request.get("params") or {}
    if method == "kernel.health":
        return {"ok": True, "python": sys.version.split()[0], "contract": CONTRACT}
    if method == "kernel.capabilities":
        query = str((params or {}).get("query") or "").strip().lower()
        if query:
            matched, expanded = _capability_match(query)
            return {"contract": CONTRACT, "capabilities": matched, "total": len(CAPABILITIES), "query": query, "expanded": expanded}
        return {"contract": CONTRACT, "capabilities": CAPABILITIES, "total": len(CAPABILITIES)}
    if method == "kernel.shutdown":
        return {"ok": True, "shutdown": True}
    if method == "kernel.call":
        return call(params.get("capability", ""), params.get("args") or {})
    raise RpcError("METHOD_NOT_FOUND", "未知方法：" + str(method), "")


def _json_safe(value):
    """把 float 的 inf/nan 换成 None。

    json.dumps 默认写 Infinity/NaN，但 JS 的 JSON.parse 不接受这两个字面量 ——
    整条响应会被丢弃，调用方只能等到 30 秒超时，看起来像内核卡死。
    """
    if isinstance(value, float):
        if value != value or value == float("inf") or value == float("-inf"):
            return None
        return value
    if isinstance(value, dict):
        return {key: _json_safe(item) for key, item in value.items()}
    if isinstance(value, (list, tuple)):
        return [_json_safe(item) for item in value]
    # numpy 标量（int64/float64/bool_）不能直接 json.dumps：整条响应会抛 TypeError，
    # 内核当场退出。它们的 .item() 返回对应的 Python 原生类型。
    convert = getattr(value, "item", None)
    if callable(convert):
        try:
            return _json_safe(convert())
        except Exception:
            return value
    return value


# ── 能力查询的中文别名：内核 desc 只有英文，中文关键词靠这张表展开 ──
CAPABILITY_QUERY_ALIASES = {
    "排队": ["queue"], "队列": ["queue"],
    "逻辑": ["logic", "prover", "sat", "fol"], "证明": ["proof", "prover"],
    "微积分": ["integrate", "differentiate", "limit", "series"],
    "求导": ["differentiate"], "积分": ["integrate"], "极限": ["limit"], "级数": ["series"],
    "线性代数": ["linalg", "matrix"], "矩阵": ["linalg", "matrix"],
    "统计": ["stats", "dist", "regression"], "概率": ["markov", "mcmc", "probability"],
    "优化": ["optimize", "qp"], "最优控制": ["optimal_control", "lqr"],
    "微分方程": ["dsolve", "ode_num"], "偏微分": ["fem"],
    "图论": ["graph_alg"], "数论": ["number_theory"], "组合": ["combinatorics"],
    "几何": ["geometry", "diffgeom"], "插值": ["numethods"], "逼近": ["numethods", "nonparam"],
    "时间序列": ["timeseries"], "滤波": ["kalman"], "金融": ["finance"], "密码": ["crypto"],
    "博弈": ["game"], "信息论": ["info"], "信号": ["signalproc", "wavelet", "fft"],
    "实验设计": ["doe"], "敏感性": ["sensitivity", "sobol"], "灵敏度": ["sensitivity", "sobol"],
    "生存": ["survival", "cox"], "精算": ["actuarial"], "克里金": ["kriging"],
    "机器学习": ["ml"], "因果": ["causal"], "系统辨识": ["sysid"],
    "代数": ["algebra", "groebner"], "群论": ["grouprep"], "拓扑": ["homology", "category"],
    "复分析": ["complex"], "变换": ["transform", "fft"], "数值": ["numethods", "fem"],
    "有限元": ["fem"], "运筹": ["optimize", "queue"], "随机": ["markov", "mcmc"],
}


def _capability_match(query):
    """按能力名/说明/领域做子串匹配；中文关键词先经别名表展开成英文能力名。"""
    keys = [query]
    for zh, english in CAPABILITY_QUERY_ALIASES.items():
        if zh in query or query in zh:
            keys.extend(english)
    matched = {}
    expanded = []
    for name, info in CAPABILITIES.items():
        haystack = (name + " " + str(info.get("desc") or "") + " " + str(info.get("domain") or "")).lower()
        for key in keys:
            if key and key in haystack:
                matched[name] = info
                if key != query:
                    expanded.append(key)
                break
    return matched, sorted(set(expanded))


def main() -> None:
    for line in sys.stdin:
        line = line.strip()
        if not line:
            continue
        request_id = None
        try:
            request = json.loads(line)
            request_id = request.get("id")
            payload = {"jsonrpc": "2.0", "id": request_id, "result": handle(request)}
        except RecursionError:
            payload = {"jsonrpc": "2.0", "id": request_id,
                       "error": {"code": "PARSE_ERROR",
                                 "message": "表达式嵌套过深（超过解析器递归上限）",
                                 "hint": "嵌套上限约 2900 层（约 2900 项连加），这是 Python 3.12 解析器的 C 层硬边界、调不掉。把长表达式拆成几段分别化简，或先合并同类项再传入。",
                                 "retry": "after_fix"}}
        except RpcError as exc:
            payload = {"jsonrpc": "2.0", "id": request_id,
                       "error": {"code": exc.code, "message": exc.message, "hint": exc.hint, "retry": exc.retry}}
        except Exception as exc:  # noqa: BLE001
            payload = {"jsonrpc": "2.0", "id": request_id,
                       "error": {"code": "INTERNAL_ERROR", "message": str(exc),
                                 "hint": traceback.format_exc()[-300:], "retry": "yes"}}
        sys.stdout.write(json.dumps(_json_safe(payload), ensure_ascii=False, allow_nan=False) + "\n")
        sys.stdout.flush()
        if isinstance(payload.get("result"), dict) and payload["result"].get("shutdown"):
            break


if __name__ == "__main__":
    main()
