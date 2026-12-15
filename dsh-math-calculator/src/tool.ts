/**
 * 工具入口：schema、execute、结果渲染。
 *
 * ## 与老 index.ts 的关系
 *
 * 老入口把「schema + 分发 + 6,000 行实现」混在一个文件里。这里只留入口该有的东西：
 * ```
 *   schema     参数与输出的完整声明（输出必须 additionalProperties:false）
 *   execute    设作用域 → 新实现优先 → 未迁移的交老入口 → 错误统一翻译
 *   render     result 是数据通道，notice 只在渲染时附上
 * ```
 *
 * 新实现由 `dispatch.ts` 提供；老入口以依赖注入的方式传进来，避免循环依赖。
 *
 * @module dsh-math-calculator/tool
 */

import { defineTool } from '@deepseek-ai/dsh-tools'
import { TOOL_DESCRIPTION, suggestOperation } from './awareness.js'
import { dispatchNew, MIGRATED_OPERATIONS } from './dispatch.js'
import { isCleanJsonValue, toJsonValue } from './core/format.js'
import { tryUnitPipeline } from './core/unit-pipeline.js'
import { entryFromResult, writeRunLog } from './core/run-log.js'
import { putRecord } from './features/data-store/store.js'

/** JSON 值（与老入口的 MathResult.value 同构）。 */
export type JsonValue = null | boolean | number | string | JsonValue[] | { [key: string]: JsonValue }
/** 错误形状（老入口的 CalcError 与新入口的 CalcError 字段一致，只是 type 的联合范围不同）。 */
type TranslatedError = { type: string; message: string; hint?: string }

/** 与老 MathResult 对齐。 */
export interface MathResult {
  ok: boolean
  operation: string
  input: string
  result: string
  precision: number
  value?: JsonValue
  variables?: { [key: string]: JsonValue }
  error?: { type: string; message: string; hint?: string }
  cached?: boolean
  notice?: string
  partial?: boolean
  failed?: number
  succeeded?: number
}

/** 老入口与错误翻译由 index.ts 注入。 */
type LegacyRunner = (args: unknown) => MathResult
type ErrorTranslator = (error: unknown, fallbackType?: string, source?: string) => TranslatedError
let legacyRunner: LegacyRunner | null = null
let errorTranslator: ErrorTranslator | null = null
let toolContext: unknown = null

/**
 * 绑定老入口（index.ts 在模块级调用一次）。
 *
 * @param run - 老 runMathTool
 * @param translate - 老 translateError
 */
export function bindLegacy(run: LegacyRunner, translate: ErrorTranslator): void {
  legacyRunner = run
  errorTranslator = translate
}

/** 保存插件上下文（apply 时调）。 */
export function setToolContext(ctx: unknown): void {
  toolContext = ctx
}

/** 输出 schema（必须完整声明，否则宿主校验会拒绝）。 */
const OUTPUT_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    ok: { type: 'boolean', required: true, description: '是否成功' },
    operation: { type: 'string', required: true, description: '实际执行的操作' },
    input: { type: 'string', required: true, description: '原始输入' },
    result: { type: 'string', required: true, description: '格式化结果' },
    precision: { type: 'integer', required: true, description: '使用的精度' },
    value: { type: 'json', description: '机器可读结果' },
    variables: { type: 'object', additionalProperties: true, description: '本次使用的变量' },
    notice: { type: 'string', description: '附加提示（渲染时展示，不进 result）' },
    cached: { type: 'boolean', description: '是否命中缓存' },
    partial: { type: 'boolean', description: '批量部分成功' },
    failed: { type: 'integer', description: '批量失败条数' },
    succeeded: { type: 'integer', description: '批量成功条数' },
    error: {
      type: 'object',
      additionalProperties: false,
      properties: {
        type: { type: 'string', required: true },
        message: { type: 'string', required: true },
        hint: { type: 'string' },
      },
    },
  },
} as const

/** 渲染。 */
function renderResult(value: unknown): Array<{ type: 'text'; text: string }> {
  const payload = (value ?? {}) as MathResult
  /**
   * 批量结果：逐条错误已写进 result 分段，不能走「ok=false 只渲染 error」那条路
   * （否则 AI 只看到一行汇总错误，看不到每条的结果）。
   */
  const batchValue = payload.value
  const isBatch = batchValue !== null && typeof batchValue === 'object' && !Array.isArray(batchValue) && Array.isArray((batchValue as { results?: unknown }).results)
  if (isBatch) {
    const text = typeof payload.result === 'string' ? payload.result : ''
    const notice = typeof payload.notice === 'string' && payload.notice !== '' ? payload.notice : ''
    return [{ type: 'text', text: notice ? text + '\n\n（' + notice + '）' : text }]
  }
  if (payload.ok === false) {
    const type = payload.error?.type ?? 'error'
    const message = payload.error?.message ?? '未知错误'
    const hint = payload.error?.hint
    return [{ type: 'text', text: hint ? '错误[' + type + ']: ' + message + '\n提示: ' + hint : '错误[' + type + ']: ' + message }]
  }
  const result = typeof payload.result === 'string' ? payload.result : String(payload.result ?? '')
  const notice = typeof payload.notice === 'string' && payload.notice !== '' ? payload.notice : ''
  return [{ type: 'text', text: notice ? result + '\n\n（' + notice + '）' : result }]
}

/**
 * 输入参数规范。
 *
 * ## 为什么不是逐字照抄老版 6,000 字符
 *
 * 老版的长度主要花在长描述上（每段都在讲「为什么」）。schema 每轮都要付 token，
 * 而参数的可发现性靠**名字与类型**，不靠段落。这里保留全部参数名与关键示例，
 * 把解释压到一行；详细用法在 `help` 里。
 */
const PARAMETER_SPEC = {
  expression: { type: 'string', description: '表达式/方程/数据。例：10^20+5、x^3*sin(x)、[[1,2],[3,4]]' },
  /** 常见别名（反馈报告：equation/equations/expr/y0/stages/raw/levels/area 都有人猜）。 */
  equation: { type: 'string', description: 'solve 的别名（等同 expression，写等式）' },
  equations: { type: 'array', items: { type: 'string' }, description: 'solve 的别名：多个方程' },
  expr: { type: 'string', description: 'solve 的别名（等同 expression）' },
  matrixB: { type: 'json', description: 'graph_alg isomorphic 的第二个邻接矩阵' },
  colorCount: { type: 'integer', description: 'graph_alg coloring 的颜色上限（不传则自动求上界）' },
  directed: { type: 'boolean', description: 'graph_alg shortest/components 是否按有向图处理' },
  matA: { type: 'json', description: 'numethods 的矩阵 A（二维数组）' },
  vecB: { type: 'json', description: 'numethods 的右端向量 b' },
  nodesX: { type: 'json', description: '插值节点 x 数组' },
  nodesY: { type: 'json', description: '插值节点 y 数组' },
  draws: { type: 'integer', description: 'bootstrap 重抽样次数（默认 2000）' },
  effect: { type: 'number', description: '效应量（Cohen\'s d 或目标比例差值）' },
  power: { type: 'number', description: '目标检验功效（默认 0.8）' },
  pvals: { type: 'array', description: '待校正的 p 值列表' },
  weights: { type: 'array', description: '样本权重' },
  nLags: { type: 'integer', description: '动态面板滞后阶（目前仅支持 1）' },
  link: { type: 'string', description: '离散选择连接函数：logit / probit' },
  priorA: { type: 'number', description: 'Beta 先验的 a 参数' },
  priorB: { type: 'number', description: 'Beta 先验的 b 参数' },
  priorMean: { type: 'number', description: '正态先验均值' },
  priorSd: { type: 'number', description: '正态先验标准差' },
  sigma: { type: 'number', description: '观测噪声标准差（贝叶斯正态更新）' },
  instruments: { type: 'json', description: 'GMM 工具变量矩阵（行=观测）' },
  horizon: { type: 'integer', description: '预测步数（时间序列）' },
  proportion: { type: 'number', description: '比例估计的样本比例（Wilson 区间）' },
  evalAt: { type: 'number', description: '插值/数值微分的求值点' },
  seq: { type: 'json', description: 'combinatorics 的数列前若干项（genfun 等）' },
  value: { type: 'string', description: 'number_theory 中 expr 的兜底别名' },
  method: { type: 'string', description: 'numethods 的方法名：lagrange/newton/cubic/pchip/romberg/simpson/gauss/central/complex/richardson/jacobi/gs/cg；signalproc:pid 的整定法：zn（缺省）/noovershoot' },
  nIter: { type: 'integer', description: 'numethods 的层数或分段数' },
  hSeq: { type: 'json', description: '收敛阶/外推的步长序列' },
  errSeq: { type: 'json', description: '收敛阶的误差序列' },
  valSeq: { type: 'json', description: 'Richardson 外推的近似值序列' },
  orderP: { type: 'number', description: 'Richardson 外推的理论阶 p（默认 2）' },
  tol: { type: 'number', description: '迭代/数值微分的容差或步长' },
  maxIter: { type: 'integer', description: '迭代法最大迭代次数' },
  polyA: { type: 'string', description: 'algebra 的第一多项式，如 "x^2-1"' },
  polyB: { type: 'string', description: 'algebra 的第二多项式，如 "x-1"' },
  moduli: { type: 'array', items: { type: 'integer' }, description: 'number_theory crt 的模数，如 [3,5]' },
  residues: { type: 'array', items: { type: 'integer' }, description: 'number_theory crt 的余数，如 [2,3]' },
  modulus: { type: 'number', description: 'specfun 椭圆积分的模数参数 m（0≤m<1），如 0.5' },
  phi: { type: 'number', description: 'specfun 椭圆积分的振幅 φ（弧度），省略即完全椭圆积分' },
  y0: { type: 'number', description: 'ode 的别名：单状态初值（等同 initial:{y:…}）' },
  stages: { type: 'array', items: { type: 'json' }, description: 'chain 的别名：段列表（等同 chain.stages）' },
  raw: { type: 'number', description: 'chain 的别名：起始值（等同 chain.raw）' },
  levels: { type: 'integer', description: 'topology structure 的别名：层数（等同 building.floors）' },
  area: { type: 'number', description: 'topology structure 的别名：单层面积 m²（等同 building.footprintM2）' },
  kind: { type: 'string', description: 'topology structure 的别名：building / vehicle' },
  massKg: { type: 'number', description: 'topology structure 的别名：载具满载质量 kg' },
  speedKph: { type: 'number', description: 'topology structure 的别名：载具巡航速度 km/h' },
  energyJ: { type: 'number', description: 'topology structure 的别名：载具可用能量 J' },
  energyPerKmJ: { type: 'number', description: 'topology structure 的别名：单位距离能耗 J/km' },
  expressions: { type: 'array', items: { type: 'json', description: '字符串或 {label?, expr, sanity?}' }, description: '批量求值，逐条独立报错（条目写 {label?, expr, sanity?}；键是 expr，写 expression 也认）' },
  terse: { type: 'boolean', description: '只回「表达式 = 结果」' },
  variables: { type: 'object', additionalProperties: true, description: '变量字典，如 {"m":500}' },
  operation: {
    type: 'string',
    /**
     * enum 让调用方一眼看到有哪些 operation（不用先查 help）。
     * 与 dispatch 的 MIGRATED_OPERATIONS 同源，避免两处清单漂移。
     */
    enum: [...new Set([...MIGRATED_OPERATIONS, 'auto'])],
    description: '默认 auto。三类门面最省心：calc（数值/公式，配 op）、derive（推演/对账，配 op）、manage（help/workspace，配 op）；也可直接用具体 op 名',
  },
  op: { type: 'string', description: '门面子命令：calc→evaluate/solve/…；derive→world/derivation/…；manage→help/workspace/…' },
  variable: { type: 'string', description: '求导/求根/积分的自变量，默认 x' },
  precision: { type: 'integer', description: '计算精度（默认 64，不要为好看调低）' },
  displayPrecision: { type: 'integer', description: '小数点后显示位数（默认 8）' },
  matrix: { type: 'json', description: '矩阵（二维数组）' },
  vector: { type: 'json', description: '向量' },
  data: { type: 'array', items: { type: 'number' }, description: '数据序列' },
  dataY: { type: 'array', items: { type: 'number' }, description: '第二条数据序列' },
  distribution: { type: 'string', description: '分布名（normal/binomial/poisson/exponential/chisquare/t；normalinv=正态逆查、quantile=经验分位数，两者都把 x 当分位数）' },
  params: { type: 'json', description: '分布参数：数组 [均值,标准差] 或对象' },
  x: { type: 'number', description: '分布求值点' },
  degree: { type: 'integer', description: '回归阶数 / 根 / PCE 多项式阶数（1..6）' },
  formula: { type: 'string', description: '公式 id 或名称' },
  solveFor: { type: 'string', description: '反解：给定目标值求这条公式的某个参数（如 solveFor:"sigma"）' },
  targetValue: { type: 'number', description: '反解的目标结果值' },
  solveRange: { type: 'object', additionalProperties: true, description: '反解的数值搜索区间 {min,max}（符号解失败时用）' },
  formulaGraph: { type: 'boolean', description: '输出公式-链结构图（公式 + 28 条链）' },
  webDepth: { type: 'number', description: 'formulas web：上下游展开层数（默认 2，最大 5）' },
  webDirection: { type: 'string', description: 'formulas web：down（下游）/ up（上游）/ both' },
  webLimit: { type: 'number', description: 'formulas web：每层最多显示几条（默认 20）' },
  dedupThreshold: { type: 'number', description: 'formulas query:"dedup" 的语义阈值（0~1，默认 0.92；越低捞得越多、误报也越多）' },
  dedupIds: { type: 'array', items: { type: 'string' }, description: 'formulas query:"dedup" 只在这些公式 id 之间比较（缺省全库；库里不存在的 id 静默忽略）' },
  webContext: { type: 'boolean', description: 'formula：调用时附带上下游（默认开；false 关闭）' },
  neighbors: { type: 'boolean', description: '配合 query:"neighbors" 列出与某公式相邻的公式（共用参数/常数/标签）' },
  formulaFocus: { type: 'string', description: '结构图焦点：公式 id 或链 id' },
  formulas: { type: 'array', items: { type: 'json', description: '"kleiber" 或 {formula,overrides?,label?}' }, description: '批量调公式' },
  overrides: { type: 'object', additionalProperties: true, description: '公式参数覆盖（与 params 等价；公式调用用 overrides 或 params，分布参数用 params 的数组/对象）' },
  query: { type: 'string', description: '检索词；"sys" 看体系链；kernel capabilities 的关键词过滤（按能力名/说明/领域匹配）' },
  recurrence: { type: 'string', description: '递推式，如 "P*2"' },
  periods: { type: 'integer', description: '递推期数（默认 12，上限 5000）' },
  initial: { type: 'json', description: '初值（ODE 初值；dynamics:lorenz 的三分量初值）' },
  from: { type: 'json', description: '定积分下界 / 区间起点（数字）；impact 里也可写节点名（字符串）' },
  to: { type: 'json', description: '定积分上界 / 区间终点（数字）；也可写目标名（字符串）' },
  steps: { type: 'integer', description: '步数（ode_num、finance 二叉树步数、dynamics 积分步数）' },
  samples: { type: 'integer', description: '采样点数' },
  at: { type: 'array', items: { type: 'number' }, description: 'ODE 精确输出时点' },
  /**
   * 本地内核（kernel operation）的参数。
   *
   * 这些键不登记进 PARAMETER_SPEC 的话，tool 层会把它们当「认不出来的参数」
   * 写进 notice —— 每次 kernel 调用都带一句误导提示（实测）。
   */
  verb: { type: 'string', description: 'route：要诊断的数学动词（如 integrate/diff/solve），用于查询它会被路由到哪个能力' },
  capability: {
    type: 'string',
    description: 'kernel 的能力名：integrate/differentiate/simplify/solve/dsolve/series/limit/linalg/stats/optimize/root_find/number_theory/fft/ode_num；health/capabilities 查内核状态',
  },
  bandwidth: { type: 'number', description: 'nonparam 的核带宽（省略用 Scott 规则）' },
  iterations: { type: 'integer', description: 'tensor/ml 的迭代次数' },
  order: { type: 'integer', description: '导数的阶 / 级数展开阶数（等同 degree）' },
  var: { type: 'string', description: '积分的自变量名（等同 variable）' },
  vars: { type: 'array', items: { type: 'string' }, description: 'optimize 的变量名，如 ["x","y"]' },
  bounds: { type: 'json', description: 'optimize 的边界 [[lo,hi],...]' },
  maximize: { type: 'boolean', description: 'optimize 求最大（默认求最小）' },
  bracket: { type: 'json', description: 'root_find 的区间 [a,b]' },
  n: { type: 'integer', description: 'number_theory 的整数（如 360）；combinatorics 的 n；signalproc:window 的点数' },
  k: { type: 'integer', description: 'combinatorics 的 k（nCr/nPr/斯特林数）' },
  y: { type: 'number', description: 'special:beta 的第二个参数' },
  transition: { type: 'json', description: 'markov 的行随机转移矩阵 [[...],...]' },
  points: { type: 'json', description: 'fractal 的点集 / geometry 的点集 [[x,y],...]' },
  polygonA: { type: 'json', description: 'geometry:intersect 的第一个多边形 [[x,y],..]' },
  polygonB: { type: 'json', description: 'geometry:intersect 的第二个多边形 [[x,y],..]' },
  polygonSet: { type: 'json', description: 'geometry:locate 的多边形集合 [[[x,y],..],..]' },
  segmentA: { type: 'json', description: 'geometry:segments 的第一条线段 [x1,y1],[x2,y2]' },
  segmentB: { type: 'json', description: 'geometry:segments 的第二条线段 [x1,y1],[x2,y2]' },
  sizes: { type: 'array', items: { type: 'number' }, description: 'fractal 的盒子边长序列' },
  output: { type: 'array', items: { type: 'number' }, description: 'sysid 的输出序列' },
  input: { type: 'array', items: { type: 'number' }, description: 'sysid 的输入序列' },
  tensor: { type: 'json', description: 'tensor 的三维数组 [[[..],[..]],..]' },
  rank: { type: 'integer', description: 'tensor 的 CP 秩（默认 2）' },
  signal: { type: 'array', items: { type: 'number' }, description: 'omp 的观测向量' },
  dictionary: { type: 'json', description: 'omp 的字典矩阵（行数=观测长度）' },
  sparsity: { type: 'integer', description: 'omp 的稀疏度（默认 len/10）' },
  kernel: { type: 'json', description: 'integral_eq 的 n×n 核矩阵' },
  rhs: { type: 'array', items: { type: 'number' }, description: 'integral_eq 的右端项' },
  nodes: { type: 'integer', description: 'integral_eq 的离散节点数（可选）' },
  a: { type: 'json', description: 'control 的状态矩阵（或 fuzzy 的隶属度数组）' },
  b: { type: 'json', description: 'control 的输入矩阵（fuzzy 的第二个隶属度数组）' },
  c: { type: 'json', description: 'control 的输出矩阵' },
  alpha: { type: 'number', description: 'fuzzy alpha_cut 的阈值（默认 0.5）' },
  elements: { type: 'array', items: { type: 'string' }, description: 'order 的元素名' },
  relations: { type: 'json', description: 'order 的有序对 [[i,j],..]，表示 i≤j' },
  // ── 内核扩展能力（M7–M10）的参数 ──
  observations: { type: 'array', items: { type: 'number' }, description: 'kalman 的观测序列' },
  x0: { type: 'number', description: 'kalman/mcmc 的初值；finance:sde 的起点' },
  p0: { type: 'number', description: 'kalman 的初始协方差' },
  q: { type: 'number', description: 'kalman 的过程噪声方差' },
  r: { type: 'number', description: 'kalman 的观测噪声方差；lqr 的 R 矩阵' },
  h: { type: 'number', description: 'kalman 的观测系数' },
  step_size: { type: 'number', description: 'mcmc 的提议步长' },
  burn: { type: 'integer', description: 'mcmc 的预热步数' },
  queryPoint: { type: 'json', description: 'kriging/geometry 的查询点 [x,y]（query 已被 formulas 检索占用）' },
  binCount: { type: 'integer', description: 'kriging:variogram 的滞后分箱数，缺省按样本数取' },
  weightMode: { type: 'string', description: "kriging:moran 的权重：inverse（反距离，缺省）/binary" },
  lags: { type: 'json', description: 'kriging:covariance 的滞后距离序列 [h,...]' },
  // ── W17 信号与信息论：窗函数 / 频响 / PID 整定 / KL / 纠错码 / Huffman / 率失真 ──
  windowName: { type: 'string', description: 'signalproc:window 的窗名：hann/hamming/blackman/kaiser/rectangular（name 已是 data 记录名）' },
  windowParam: { type: 'number', description: 'signalproc:window 的附加参数（kaiser 的 beta，默认 6）' },
  frequencies: { type: 'json', description: 'signalproc:freqresp 的角频率点 [omega,...]（rad/s）' },
  d: { type: 'number', description: 'signalproc:freqresp 的直通项 D（缺省 0）' },
  ku: { type: 'number', description: 'signalproc:pid 的临界增益 Ku（Ziegler-Nichols 法）' },
  tu: { type: 'number', description: 'signalproc:pid 的临界周期 Tu（秒）' },
  qProbabilities: { type: 'json', description: 'info:kl 的参考分布 q（q 已被 kalman 过程噪声占用）' },
  bits: { type: 'array', items: { type: 'integer' }, description: 'info:hamming 的比特数组（4 位数据编码，7 位码字译码）' },
  symbols: { type: 'json', description: 'info:huffman 的符号名数组 ["a","b",...]' },
  freqs: { type: 'json', description: 'info:huffman 的各符号频率 [45,13,...]' },
  distortion: { type: 'number', description: 'info:ratedistortion 的目标失真度 D' },
  sourceVar: { type: 'number', description: 'info:ratedistortion 的高斯源方差 sigma^2（缺省按二元等概源算）' },
  // W18 博弈、金融与密码
  lorenzSigma: { type: 'number', description: 'dynamics:lorenz 的 σ（缺省 10）' },
  lorenzRho: { type: 'number', description: 'dynamics:lorenz 的 ρ（缺省 28）' },
  lorenzBeta: { type: 'number', description: 'dynamics:lorenz 的 β（缺省 8/3）' },
  section: { type: 'number', description: 'dynamics:poincare 的截面位置（z 值，缺省 27）' },
  players: { type: 'json', description: 'game:shapley 的玩家名数组，缺省按 P1、P2 …' },
  coalitionValues: { type: 'json', description: 'game:shapley 的联盟值，按位掩码顺序，长度须为 2 的幂' },
  piles: { type: 'array', items: { type: 'integer' }, description: 'game:sg 的 Nim 各堆石子数' },
  simulations: { type: 'integer', description: 'finance:montecarlo 的模拟路径数（缺省 100000）' },
  sdeType: { type: 'string', description: 'finance:sde 的随机过程：gbm（缺省）/ou' },
  rateModel: { type: 'string', description: 'finance:rates 的利率模型：vasicek（缺省）/cir' },
  speed: { type: 'number', description: 'finance 的均值回复速度（ou 的 θ、vasicek 的 a）' },
  longRate: { type: 'number', description: 'finance:rates 的长期均值水平（Vasicek 的 b、CIR 的 θ）' },
  optionType: { type: 'string', description: 'finance:greeks 的期权类型：call（缺省）/put' },
  riskHorizon: { type: 'number', description: 'finance:risk 的风险持有期（年，缺省 1）' },
  privateA: { type: 'number', description: 'crypto:dh 的甲方私钥' },
  privateB: { type: 'number', description: 'crypto:dh 的乙方私钥' },
  drift: { type: 'number', description: 'finance 的漂移率（montecarlo / risk / sde，缺省取 rate）' },
  // W19 其余小项：区间/进制/舍入、模糊关系与粗糙集、因果 DAG 与匹配、分形与 L 系统
  intervalA: { type: 'json', description: 'misc:interval 的第一个区间 [下界, 上界]' },
  intervalB: { type: 'json', description: 'misc:interval 的第二个区间 [下界, 上界]' },
  valueText: { type: 'string', description: 'misc:base/round 的输入数字文本（如 255、1.5、2.5）' },
  fromBase: { type: 'integer', description: 'misc:base 的源进制 2..36，缺省 10' },
  toBase: { type: 'integer', description: 'misc:base 的目标进制 2..36，缺省 10' },
  digits: { type: 'integer', description: 'misc:round 的目标小数位（可为负，-20..100）' },
  roundMode: { type: 'string', description: 'misc:round 的舍入法：half_even（缺省）/half_up/floor/ceil/trunc' },
  relationA: { type: 'json', description: 'fuzzy:relation 的左模糊关系矩阵' },
  relationB: { type: 'json', description: 'fuzzy:relation 的右模糊关系矩阵' },
  ruleStrengths: { type: 'json', description: 'fuzzy:inference 的规则触发强度数组（0..1）' },
  ruleCenters: { type: 'json', description: 'fuzzy:inference 的规则输出中心数组' },
  equivalence: { type: 'json', description: 'fuzzy:rough_approx 的等价类编号数组（每对象一个）' },
  targetSet: { type: 'json', description: 'fuzzy:rough_approx 的目标集对象下标' },
  decisionTable: { type: 'json', description: 'fuzzy:rough_reduct 的决策表（每行末列为决策）' },
  outcomes: { type: 'json', description: 'causal:potential 的 [[处理 0/1, 结果]]；causal:pscore 的结果向量' },
  treatment: { type: 'string', description: 'causal:dag 的处理结点名' },
  outcome: { type: 'string', description: 'causal:dag 的结果结点名' },
  treatmentBinary: { type: 'json', description: 'causal:pscore 的处理指示数组（0/1）' },
  runningX: { type: 'json', description: 'causal:rdd 的驱动变量观测' },
  runningY: { type: 'json', description: 'causal:rdd 的结果观测' },
  refutations: { type: 'integer', description: 'causal:refute 的置换次数（10..20000，缺省 1000）' },
  ratios: { type: 'json', description: 'fractal:hausdorff 的相似比数组（0<r<1）' },
  transforms: { type: 'json', description: 'fractal:ifs 的仿射变换数组（每项 a,b,c,d,e,f）' },
  axiom: { type: 'string', description: 'fractal:lsystem 的起始符号串' },
  rules: { type: 'json', description: 'fractal:lsystem 的重写规则，如 {"F":"FF"}' },
  dist: { type: 'string', description: 'survival:param 的分布名（family 的别名）：weibull/exponential/lognormal/loglogistic' },
  ultimateGain: { type: 'number', description: 'signalproc:pid 的终极增益 Ku（ku 的别名）' },
  ultimatePeriod: { type: 'number', description: 'signalproc:pid 的临界振荡周期 Tu（tu 的别名）' },
  // ── W10 机器学习扩 op / 张量分解 / 压缩感知的参数 ──
  folds: { type: 'integer', description: '交叉验证的折数（默认 4）' },
  startPoint: { type: 'json', description: 'ml gradient 的起点（缺省全 0；start 已被区间起点占用）' },
  ridgeLambda: { type: 'number', description: 'ml ridge 的正则强度 λ（0 = 普通最小二乘）' },
  ranks: { type: 'json', description: 'decomp tucker 的各模态秩 [r1,r2,r3]' },
  maxRank: { type: 'integer', description: 'decomp rank 的最大尝试秩' },
  tolerance: { type: 'number', description: 'decomp 的数值容差（默认 1e-6）' },
  tensorA: { type: 'json', description: 'decomp contract 的第一个张量' },
  tensorB: { type: 'json', description: 'decomp contract 的第二个张量' },
  modes: { type: 'json', description: 'decomp contract 的收缩模式对 [[i,j],..]' },
  atoms: { type: 'integer', description: 'decomp dictionary 的原子个数' },
  trials: { type: 'integer', description: 'decomp rip 的随机抽样次数' },
  delta: { type: 'number', description: 'decomp recovery 的 RIP 常数 δ（缺省按抽样估计）' },
  cost: { type: 'json', description: 'optimize integer：目标系数向量（maximize 为真时求最大）' },
  intVars: { type: 'json', description: 'optimize integer：整数变量下标（缺省全部整数）' },
  ineqMatrix: { type: 'json', description: 'optimize integer/duality：不等式约束矩阵 A（A·x ≤ b）' },
  ineqVector: { type: 'json', description: 'optimize integer/duality：不等式约束右端 b' },
  eqMatrix: { type: 'json', description: 'optimize integer：等式约束矩阵（Aeq·x = beq）' },
  eqVector: { type: 'json', description: 'optimize integer：等式约束右端 beq' },
  objectives: { type: 'json', description: 'optimize pareto：目标表达式字符串数组（至少两个）' },
  paretoSamples: { type: 'integer', description: 'optimize pareto：权重网格采样数（5..201，缺省 21）' },
  jobDurations: { type: 'json', description: 'optimize scheduling：各工件加工时长' },
  secondDurations: { type: 'json', description: 'optimize scheduling：两机时第二台机器的加工时长' },
  dueDates: { type: 'json', description: 'optimize scheduling：各工件交期（给 EDD 与总延迟）' },
  machines: { type: 'integer', description: 'optimize scheduling：机台数（1 单机 SPT/EDD，2 两机 Johnson）' },
  domains: { type: 'json', description: 'optimize csp：变量取值域，形如 {"x":[1,2,3]}（注意是对象不是数组）' },
  cspConstraints: { type: 'json', description: 'optimize csp：约束表达式数组，如 ["x != y","x + y == 3"]（避免与 optimize 的 constraints 撞名）' },
  stateGain: { type: 'number', description: 'optimal_control hjb：状态增益 a（ẋ = a·x + b·u）' },
  inputGain: { type: 'number', description: 'optimal_control hjb：输入增益 b' },
  rho: { type: 'number', description: 'optimal_control hjb：折现率 ρ（缺省 0）' },
  momentum: { type: 'string', description: 'optimal_control：共轭动量的符号名（缺省 p）' },
  controlVar: { type: 'string', description: 'optimal_control pontryagin：控制量符号名（给了才算 ∂H/∂u = 0）' },
  uMax: { type: 'number', description: 'optimal_control mpc：控制量幅值上限（超限时截断并加 notice）' },
  transitions: { type: 'json', description: 'optimal_control dynamic_programming：转移概率 [状态][动作][次状态]' },
  rewards: { type: 'json', description: 'optimal_control dynamic_programming：即时奖励 [状态][动作]' },
  discount: { type: 'number', description: 'optimal_control dynamic_programming：折现因子（0..1，缺省 0.9）' },
  // W11 排队论 / 卡尔曼扩 / MCMC 扩 / 系统辨识扩
  arrivalRate: { type: 'number', description: 'queue：到达率 λ（M/M/1、M/M/c、M/G/1 等）' },
  serviceRate: { type: 'number', description: 'queue：单服务台服务率 μ' },
  servers: { type: 'integer', description: 'queue mmc：服务台数 c' },
  stateLevel: { type: 'integer', description: 'queue mm1：要输出的稳态概率对应的队长 k' },
  serviceCv: { type: 'number', description: 'queue mg1：服务时间变异系数 Cs（缺省 1，即指数分布）' },
  arrivalRates: { type: 'json', description: 'queue network：各节点外部到达率向量 γ' },
  serviceRates: { type: 'json', description: 'queue network：各节点服务率向量' },
  routingMatrix: { type: 'json', description: 'queue network：路由矩阵 P（P[i][j] 为 i 完成后去 j 的概率）' },
  birthRates: { type: 'json', description: 'queue birth_death：各状态出生率' },
  deathRates: { type: 'json', description: 'queue birth_death：各状态死亡率' },
  queueLength: { type: 'number', description: 'queue little：平均队长 L（与 responseTime 任给其一）' },
  responseTime: { type: 'number', description: 'queue little：平均逗留时间 W（与 queueLength 任给其一）' },
  priorityRates: { type: 'json', description: 'queue priority：各类到达率（按优先级从高到低）' },
  priorityServices: { type: 'json', description: 'queue priority：各类服务率' },
  transitionExpr: { type: 'string', description: 'kalman ekf/ukf/particle：状态转移表达式（变量 x）' },
  observationExpr: { type: 'string', description: 'kalman ekf/ukf/particle：观测表达式（变量 x）' },
  ukfAlpha: { type: 'number', description: 'kalman ukf：sigma 点扩散参数 α（缺省 1；1 维不要设小，否则权重病态）' },
  ukfBeta: { type: 'number', description: 'kalman ukf：先验分布参数 β（缺省 2，高斯最优）' },
  ukfKappa: { type: 'number', description: 'kalman ukf：次级缩放 κ（缺省 0）' },
  particles: { type: 'integer', description: 'kalman particle：粒子数（10..20000）' },
  conditionals: { type: 'json', description: 'mcmc gibbs：各变量的条件对数密度表达式数组' },
  sliceWidth: { type: 'number', description: 'mcmc gibbs：切片采样宽度（缺省 1）' },
  leapfrog: { type: 'integer', description: 'mcmc hmc：leapfrog 步数（缺省 10）' },
  proposalMean: { type: 'number', description: 'mcmc importance：提议分布均值' },
  proposalSd: { type: 'number', description: 'mcmc importance：提议分布标准差' },
  chains: { type: 'json', description: 'mcmc rhat：多条链的样本矩阵（链数至少 2，每链至少 4）' },
  na: { type: 'integer', description: 'sysid armax：自回归阶 na' },
  nc: { type: 'integer', description: 'sysid armax：滑动平均阶 nc' },
  blockRows: { type: 'integer', description: 'sysid statespace/subspace：块 Hankel 行数' },
  ranges: { type: 'json', description: 'sensitivity：各变量物理区间 [[low,high],...]（缺省 [0,1]^d）' },
  lengthScale: { type: 'number', description: 'sensitivity gp 的 RBF 核长度尺度（缺省按样本自动）' },
  noise: { type: 'number', description: 'sensitivity gp 的观测噪声（缺省 1e-8）' },
  runs: { type: 'integer', description: 'doe 的运行次数（d-optimal 选点数、分数因子行数）' },
  centerPoints: { type: 'integer', description: 'doe rsm 的中心点重复次数' },
  blocks: { type: 'integer', description: 'doe blocking 的区组数（2..8）' },
  values: { type: 'json', description: 'doe analysis 的响应值数组（与设计点同序）' },
  dim: { type: 'integer', description: 'sobol halton/lhs 的维数' },
  bins: { type: 'integer', description: 'sobol quality 的卡方分箱数（缺省 10）' },
  model: { type: 'string', description: 'kriging 的变差函数（exponential/spherical/gaussian）；ml cv 的模型类型（linreg/logreg）' },
  sill: { type: 'number', description: 'kriging 的基台值' },
  range: { type: 'number', description: 'kriging 的变程' },
  nugget: { type: 'number', description: 'kriging 的块金效应' },
  times: { type: 'array', items: { type: 'number' }, description: 'survival 的随访时间' },
  times2: { type: 'array', items: { type: 'number' }, description: 'survival logrank 的第二组时间' },
  events2: { type: 'array', items: { type: 'number' }, description: 'survival logrank 的第二组事件' },
  point: { type: 'json', description: 'sensitivity 的求值点 {变量:值} 或数组' },
  factors: { type: 'integer', description: 'doe 的因子数（1..7）' },
  doeLevels: { type: 'integer', description: 'doe 的水平数（2..5）；levels 已被 topology 占用' },
  fraction: { type: 'integer', description: 'doe 的部分因子次数（4/8/16/32/64）' },
  logpdf: { type: 'string', description: 'mcmc 的对数密度表达式（用 x）' },
  clauses: { type: 'json', description: 'logic 的 CNF 子句数组' },
  varCount: { type: 'integer', description: 'logic 的变量数（可选）；variables 已被表达式变量字典占用' },
  design: { type: 'json', description: 'ml 的设计矩阵（行=样本）；x 已被 dist 求值点占用' },
  qMatrix: { type: 'json', description: 'lqr 的状态代价矩阵 Q；q 已被 kalman 占用' },
  rMatrix: { type: 'json', description: 'lqr 的控制代价矩阵 R；r 已被 kalman 占用' },
  probabilities: { type: 'array', items: { type: 'number' }, description: 'info entropy 的概率分布；distribution 已被 dist 占用' },
  atPoint: { type: 'json', description: 'complex 的极点位置：表达式文本或数字（如 "0"、0、"1+i"）；at 已被 ODE 时点数组占用' },
  mobius: { type: 'json', description: 'complex conformal 的 Möbius 系数 [a,b,c,d]（复数文本或数字）' },
  mapPoint: { type: 'json', description: 'complex conformal 的取值点 z（复数文本或数字）' },
  path: { type: 'string', description: 'complex contour 的路径参数化，如 exp(I*t)' },
  term: { type: 'string', description: 'transform ztrans 的通项 a_n（关于 n 的表达式）' },
  sets: { type: 'json', description: 'combinatorics inclusion 的集合数组，如 [[1,2,3],[2,3,4]]' },
  targetVar: { type: 'string', description: 'transform 的目标变量（laplace 的 s、fourier 的 k、ztrans 的 z）' },
  samplePoints: { type: 'json', description: 'kriging 的样本点 [[x,y,z],..]；samples 已被 ode_num 占用' },
  labels: { type: 'array', items: { type: 'number' }, description: 'ml/econometrics 的响应变量；y 已被 special 占用' },
  polynomials: { type: 'json', description: 'groebner 的生成元表达式数组' },
  monomialOrder: { type: 'string', description: 'groebner 的单项式序：lex/grlex/grevlex；order 已被数值阶数占用' },
  objects: { type: 'array', items: { type: 'string' }, description: 'category 的对象名' },
  morphisms: { type: 'json', description: 'category 的态射 [{name,from,to},..]' },
  composition: { type: 'json', description: 'category 的复合表 [[f,g,h],..] 表示 h=g∘f' },
  facets: { type: 'json', description: 'homology 的最大面数组' },
  premises: { type: 'json', description: 'proofcheck 的前提 CNF / prover 的前提公式数组，如 ["forall x. man(x) -> mortal(x)", "man(socrates)"]' },
  conclusion: { type: 'string', description: 'prover：待证结论公式，如 "mortal(socrates)"' },
  domain: { type: 'json', description: 'prover model_check：个体域数组（最多 5 个元素），缺省从公式常量推断' },
  maxSteps: { type: 'integer', description: 'prover resolve：归结搜索子句上限（默认 64，最大 256）' },
  proofSteps: { type: 'json', description: 'proofcheck 的证明步骤 [{clauses},..]' },
  generators: { type: 'json', description: 'grouprep 的置换生成元数组' },
  poly: { type: 'string', description: 'numberfield 的多项式，如 "x^2-5"' },
  primeP: { type: 'integer', description: 'numberfield factor_prime 的素数' },
  sourceNode: { type: 'integer', description: 'graph_alg flow 的源节点编号（默认 0）' },
  sinkNode: { type: 'integer', description: 'graph_alg flow 的汇节点编号（默认末节点）' },
  hessian: { type: 'json', description: 'qp 的二次项矩阵 Q（n×n，目标 0.5 xQx + cx）' },
  linear: { type: 'json', description: 'qp 的一次项系数 c（长度 n）' },
  ineq: { type: 'json', description: 'qp 的不等式约束矩阵 A（A x <= b）' },
  ineqB: { type: 'json', description: 'qp 的不等式约束右端 b' },
  lower: { type: 'json', description: 'qp 的变量下界（标量或长度 n 的数组）' },
  dimension: { type: 'integer', description: 'sobol 的维数（默认 2）' },
  unitDimension: { type: 'string', description: 'unit_custom 的量纲名（length/mass/time/volume/area/temperature…）；也可放进 unit:{dimension}' },
  scramble: { type: 'boolean', description: 'sobol 是否打乱（默认 false）' },
  level: { type: 'integer', description: 'wavelet 的分解层数（默认 1）' },
  covariates: { type: 'json', description: 'cox 的协变量矩阵（每行一个样本）' },
  gridN: { type: 'integer', description: 'fem2d 的网格划分数（默认 8）' },
  treated: { type: 'array', items: { type: 'number' }, description: 'causal 的处理组' },
  control: { type: 'array', items: { type: 'number' }, description: 'causal 的对照组' },
  post: { type: 'json', description: 'causal did 的后测 [处理组,对照组]' },
  instrument: { type: 'array', items: { type: 'number' }, description: 'causal iv 的工具变量' },
  source: { type: 'json', description: 'fem 的源项（常数或各节点值）' },
  left: { type: 'number', description: 'fem 的左边界值' },
  right: { type: 'number', description: 'fem 的右边界值' },
  qx: { type: 'array', items: { type: 'number' }, description: 'actuarial 的单年死亡概率' },
  rate: { type: 'number', description: 'actuarial 的利率；finance 的无风险利率' },
  age: { type: 'number', description: 'actuarial 的初始人数（默认 100000）' },
  p: { type: 'integer', description: 'crypto rsa_keygen 的素数 p' },
  m: { type: 'integer', description: 'crypto 的底数/明文' },
  e: { type: 'integer', description: 'crypto 的指数' },
  point1: { type: 'json', description: 'crypto ecc_add 的第一个点 [x,y]' },
  point2: { type: 'json', description: 'crypto ecc_add 的第二个点 [x,y]' },
  spot: { type: 'number', description: 'finance 的标的价格' },
  strike: { type: 'number', description: 'finance 的行权价' },
  time: { type: 'number', description: 'finance 的到期时间（年）' },
  volatility: { type: 'number', description: 'finance 的波动率' },
  cashflows: { type: 'array', items: { type: 'number' }, description: 'finance 的现金流序列' },
  payoff: { type: 'json', description: 'game 的行方收益矩阵 2×2' },
  payoff2: { type: 'json', description: 'game 的列方收益矩阵 2×2' },
  map: { type: 'string', description: 'dynamics 的一维映射表达式（用 x 与 r）' },
  parameter: { type: 'number', description: 'dynamics 的参数值' },
  joint: { type: 'json', description: 'info 的联合概率矩阵' },
  error_rate: { type: 'number', description: 'info 的 BSC 误码率' },
  cutoff: { type: 'number', description: 'signalproc 的归一化截止频率' },
  algebra: { type: 'string', description: 'lie 的李代数标签，如 A2/B3/G2' },
  metric: { type: 'json', description: 'diffgeom 的 2×2 度量表达式' },
  coords: { type: 'array', items: { type: 'string' }, description: 'diffgeom 的坐标名' },
  groups: { type: 'array', items: { type: 'string' }, description: 'econometrics 的个体标签' },
  clauses1: { type: 'json', description: 'proof 的第一侧 CNF' },
  clauses2: { type: 'json', description: 'proof 的第二侧 CNF' },
  system: { type: 'object', additionalProperties: true, description: 'ode_num 的方程对象，如 {"y":"-k*y"}' },
  t0: { type: 'number', description: 'ode_num 起始时刻（默认 0）' },
  t1: { type: 'number', description: 'ode_num 结束时刻（默认 1）' },
  inverse: { type: 'boolean', description: 'fft 逆变换' },
  func: { type: 'string', description: 'dsolve 的函数名（默认 y）' },
  ci: { type: 'number', description: 'stats 的置信水平' },
  world: { type: 'object', additionalProperties: true, description: '世界参数（planetMass/orbitAU/...）。world 成功后自动记进当前工作区；derivation/impact/feasibility/quick_feasible/topology 不传就沿用，显式传优先，world:{} 表示回地球参数' },
  planetRadius: { type: 'number', description: '行星半径（地球=1）' },
  planetMass: { type: 'number', description: '行星质量（地球=1）' },
  rotationHours: { type: 'number', description: '自转周期（小时）' },
  obliquityDeg: { type: 'number', description: '轴倾角（度）' },
  terrain: { type: 'object', additionalProperties: true, description: '地形参数（kind/elevation/distanceToSea/...）' },
  constants: { type: 'object', additionalProperties: true, description: '常数覆盖（c/G/alpha_fs/...）' },
  helpTopic: { type: 'string', description: 'help 节名' },
  derivation: { type: 'string', description: '推演子命令（29 个）。未显式传 world 时沿用当前工作区记住的世界参数（notice 会说明来源）' },
  layer: { type: 'string', description: '接口卡层（P1—P5）' },
  claims: { type: 'json', description: 'feasibility 用对象 {约束id:值}；units_audit 用数组 [{name,unit}]' },
  listConstraints: { type: 'boolean', description: '只列物理上限' },
  unitValue: { type: 'json', description: '换算数值（数字，或纯数值算式如 3.14159*1000^3/3）' },
  unitFrom: { type: 'string', description: '源单位' },
  unitTo: { type: 'string', description: '目标单位' },
  customUnits: { type: 'array', items: { type: 'json' }, description: '自定义单位 {name,dimension,factor}' },
  unitScales: { type: 'object', additionalProperties: true, description: '单位缩放（derive units 子命令）' },
  bodyName: { type: 'string', description: '天体 id 或中文名' },
  bodyKind: { type: 'string', description: '天体类别' },
  bodyType: { type: 'string', description: '天体类型' },
  bodyEvidence: { type: 'string', description: '证据等级' },
  bodyConstant: { type: 'string', description: '改哪个常数看天体传导' },
  bodyFactor: { type: 'number', description: '常数倍数' },
  quickFeasible: { type: 'object', additionalProperties: true, description: '一句话可行性 {claim,world?}' },
  hierarchy: { type: 'object', additionalProperties: true, description: '编制树 {levels,tree,base|total} 或 {nodes}' },
  base: { type: 'json', description: 'diverge：基线 {actors,edges,steps,seed}' },
  variant: { type: 'json', description: 'diverge：变体（可覆盖 seed/actors/edges）' },
  dataAction: { type: 'string', enum: ['put', 'get', 'query', 'search', 'lineage', 'stats', 'export', 'import', 'compact', 'migrate'], description: 'data：put/get/query/lineage/stats/export/import/compact' },
  dataVersion: { type: 'integer', description: 'data get：取历史版本（1 起）' },
  compactThreshold: { type: 'number', description: 'data compact：行数阈值（默认 500）' },
  id: { type: 'string', description: 'data：记录 id（如 model:北境军）' },
  tags: { type: 'array', items: { type: 'string' }, description: 'data put：标签' },
  refs: { type: 'array', items: { type: 'string' }, description: 'data put：引用（血缘上游 id）' },
  payload: { type: 'json', description: 'data put：数据本体' },
  tag: { type: 'string', description: 'data query：按标签过滤' },
  dataJson: { type: 'string', description: 'data import：JSON 记录数组' },
  worldTopology: { type: 'string', enum: ['sphere', 'plane'], description: 'world-map：sphere（球体，经度环绕）或 plane（天圆地方）' },
  planetRadiusKm: { type: 'number', description: 'world-map：星球半径 km（默认 6371）' },
  mapDistance: { type: 'json', description: 'world-map：两点距离 {from:{x,y},to:{x,y}}' },
  climate: { type: 'boolean', description: 'world-map：叠加气候层（温度/降水/分区/可耕率）' },
  globalMeanK: { type: 'number', description: '气候：全球平均温度 K（默认 288）' },
  greenhouseK: { type: 'number', description: '气候：温室增量 K（默认 33）' },
  useMap: { type: 'boolean', description: 'world/world-build：用地图+气候反算可耕率' },
  mapSeed: { type: 'number', description: 'world-build：地图种子' },
  crossValues: { type: 'json', description: 'chain：跨链取值 {链 id: {步号: 数值}}，给 crossFlow 声明的参数' },
  mapWidth: { type: 'integer', description: 'world-map：网格宽（默认 720）' },
  mapHeight: { type: 'integer', description: 'world-map：网格高（默认 90）' },
  seaLevel: { type: 'number', description: 'world-map：陆地目标占比（默认 0.29，即地球量级）' },
  mountainScale: { type: 'number', description: 'world-map：山脉强度（默认 1）' },
  riverCount: { type: 'number', description: 'world-map：河流条数（默认 24）' },
  nationCount: { type: 'number', description: 'world-map：国家数（默认 8，Voronoi 分区）' },
  mineralDensity: { type: 'number', description: 'world-map：矿产密度（默认 0.02）' },
  edits: { type: 'json', description: 'world-map：编辑 [{x,y,height?,seaLevel?,nation?}]（改地形/海陆/国界）' },
  profile: { type: 'string', description: 'world：profile:"full" 追加完整世界编排（承载力/人口/粮食/疆域/瓶颈）' },
  quick: { type: 'boolean', description: 'feasibility：quick:true 快速判定' },
  initialPopulation: { type: 'number', description: 'world（profile:full）/ world-build：初始人口' },
  muPerPerson: { type: 'number', description: 'world-build：人均耕地（亩，默认 15）' },
  checkId: { type: 'string', description: 'crosscheck：只跑某一项（如 gravity）' },
  stocks: { type: 'json', description: 'simulate：存量 {name:{initial,unit}}' },
  flows: { type: 'json', description: 'simulate：流量 {name:{to,rate}}（rate 可用存量名与 t）' },
  dt: { type: 'number', description: 'simulate 的步长（年，默认 1）；dynamics:lorenz 的积分步长（默认 0.01）' },
  simSteps: { type: 'number', description: 'simulate：步数（默认 100）' },
  objective: { type: 'string', description: 'optimize：目标名（如 profit）' },
  opType: { type: 'string', enum: ['max', 'min'], description: 'optimize：最大化/最小化' },
  constraints: { type: 'json', description: 'optimize：约束 {资源:{max,min}}；prover:lra 传出约束字符串数组' },
  lpVariables: { type: 'json', description: 'optimize：变量系数 {x:{资源:消耗, 目标:贡献}}' },
  integers: { type: 'array', items: { type: 'string' }, description: 'optimize：整数变量名' },
  actors: { type: 'array', items: { type: 'object', additionalProperties: true }, description: 'conflict：行动者 [{id,wealth}]' },
  seed: { type: 'number', description: '确定性随机种子（conflict / sensitivity / sobol / doe / finance 蒙特卡洛，同 seed 同结果）' },
  randomSeed: { type: 'string', description: 'random：世界种子文本（同种子同结果）' },
  currencyAction: { type: 'string', description: 'currency：list / get（默认 list）' },
  currencyKind: { type: 'string', description: 'currency list：modern / ancient / fantasy' },
  currencyCode: { type: 'string', description: 'currency get：代码或中文名/缩写（CNY/USD/两）' },
  label: { type: 'string', description: 'calls 条目 / expressions：给这条结果打标签（仅展示）' },
  count: { type: 'number', description: 'random：序列长度（默认 10，上限 1000）' },
  min: { type: 'number', description: 'random：下界（默认 0）' },
  max: { type: 'number', description: 'random：上界（默认 1）' },
  integer: { type: 'boolean', description: 'random：取整数（默认 false = 浮点）' },
  randomActors: { type: 'array', items: { type: 'string' }, description: 'random：行为映射的实体名列表' },
  randomTraits: { type: 'json', description: 'random：特征表 {名称:{min,max}} 或 {名称:{choices:[...]}}' },
  algorithm: { type: 'string', description: 'random：算法（默认 xoshiro256pp；lcg 仅序列）' },
  series: { type: 'array', items: { type: 'object', additionalProperties: true }, description: 'history：指标时间序列 [{year,value}]' },
  minEpochYears: { type: 'number', description: 'history：最小纪元长度（年，默认 10）' },
  smoothing: { type: 'number', description: 'history：平滑窗口（年，默认 1=不平滑）' },
  crisisDrop: { type: 'number', description: 'history：危机阈值（跌幅比例，默认 0.2）' },
  simulate: { type: 'json', description: 'history：一站式模拟 {actors,edges,steps,seed}（先跑冲突模型再切纪元）' },
  historyThreshold: { type: 'number', description: 'history：转折重要性阈值（默认 0.05）' },
  saveAs: { type: 'string', description: '把本次结果自动写进统一数据层（记录名）' },
  target: { type: 'string', description: 'backtrace：目标描述，如「这座窑一天烧多少煤」' },
  given: { type: 'array', items: { type: 'string' }, description: 'backtrace：已知参数名（不再展开）' },
  maxDepth: { type: 'number', description: 'backtrace：展开深度（默认 2）' },
  astro: {
    type: 'json',
    description: '天文：真实地球历表 + 任意天体轨道 + 引力相对论 + 历法与观测科技。action 十四个：sun|position（太阳位置）、rise-set（日出日落）、moon（月相）、solar-validation；orbit（单天体轨道）、binary（双星）、system（多行星+卫星，出希尔球/洛希极限）、world-calendar（world 参数推历法）、calendar（直接给历法参数）、calendar-convert（历法换算）、gravity（圆轨道/逃逸/潮汐）、relativity（史瓦西半径/光子球/ISCO/时间膨胀/红移）、tech（观测精度→科技能力六链）。常用字段：date、lat、lon、elevation、massKg、radiusM、speedMps、separationM、bodies、starMass、orbitAU、elements、system、device（telescope|sextant|clock|pendulum|shadow|calendar-drift）、precision、yearErrorDays、rotationHours、orbitDays、obliquityDeg、moonPeriodDays、moonSemiMajorAu、planetMassEarth',
  },
  document: {
    type: 'json',
    description: '文档：{action:"extract|tables|numbers", path:"某.pdf", text?}——PDF 文本/表格/数字台账（不做 OCR）',
  },
  topology: {
    type: 'json',
    description: '拓扑：{action:"model|route|sightline|reachable|structure|rules|org|terrain|ship", nodes, edges, from, to, mode, maxKm, units, compartments, passages, entry, building, vehicle, rules}；building/vehicle 不传 world 时沿用工作区那份（限高按重力算）',
  },
  world_state: { type: 'object', additionalProperties: true, description: '设定库 {action,entries?,id?,query?}' },
  chain: { type: 'object', additionalProperties: true, description: '链条传导 {stages,raw}' },
  threshold: { type: 'object', additionalProperties: true, description: '阈值判断 {value,thresholds}' },
  scaling: { type: 'object', additionalProperties: true, description: '缩放判定 {law,from,to}' },
  anchor: { type: 'json', description: '锚定：anchor op 传 {anchor,anchors} 对象；derivation backSolve 传锚点 id（字符串）' },
  text: { type: 'string', description: 'extract_numbers / units_audit 的正文' },
  keepNoise: { type: 'boolean', description: '保留噪音行' },
  limit: { type: 'integer', description: '最多抽多少条' },
  events: { type: 'array', items: { type: 'json' }, description: 'timeline_check 事件；survival 也可用（事件标记 1/0 的数字数组）' },
  maxSpan: { type: 'number', description: 'timeline_check 最大跨度（年）' },
  overlapAllowed: { type: 'boolean', description: '允许时间线重叠' },
  anchorValue: { type: 'number', description: 'backSolve 目标值' },
  compareFrom: { type: 'string', description: 'compare 起始版本' },
  compareTo: { type: 'string', description: 'compare 目标版本' },
  diffA: { type: 'string', description: 'diff 版本 A' },
  diffB: { type: 'string', description: 'diff 版本 B' },
  fantasyAbility: { type: 'object', additionalProperties: true, description: '幻想能力定义' },
  fantasyDemand: { type: 'number', description: '幻想需求值' },
  fantasyPhysical: { type: 'number', description: '纯物理提供量' },
  fantasyBodyArea: { type: 'number', description: '施术者体表面积' },
  lyapunov: { type: 'number', description: 'Lyapunov 指数' },
  observerKind: { type: 'string', description: '观测者类型' },
  timelineFrom: { type: 'number', description: '时间轴起点 Gyr' },
  timelineTo: { type: 'number', description: '时间轴终点 Gyr' },
  timelineSteps: { type: 'integer', description: '时间轴采样数' },
  whitepaperMode: { type: 'string', description: 'whitepaper | prompt' },
  traceTarget: { type: 'string', description: '溯源/影响面目标' },
  costKind: { type: 'string', description: 'timeline | phase | backsolve | sweep' },
  costX: { type: 'number', description: '相图 X 步数' },
  costY: { type: 'number', description: '相图 Y 步数' },
  costIterations: { type: 'integer', description: '逆推迭代数' },
  costCombos: { type: 'integer', description: '扫描组合数' },
  costWithPipeline: { type: 'boolean', description: '时间轴是否跑推演栈' },
  inheritDerived: { type: 'string', description: '衍生表名' },
  inheritBase: { type: 'string', description: '基线表名' },
  inheritCheck: { type: 'boolean', description: '校验继承关系' },
  inheritSync: { type: 'boolean', description: '列出受影响的表' },
  tableNames: { type: 'array', items: { type: 'string' }, description: '已存在的表名' },
  workspace: { type: 'string', description: '工作区名' },
  what: { type: 'string', description: 'workspace export 的导出项：formulas/systems/help/units/constants/bodies/entities/world_state/all' },
  note: { type: 'string', description: '归档备注；unit_custom 的单位说明（写进清单）' },
  flipClaim: { type: 'string', description: '翻转判据 id' },
  flipEpsilon: { type: 'number', description: '扰动幅度' },
  flipBase: { type: 'number', description: '扰动基线' },
  /**
   * 以下为补齐项（2026-11-16 实测记录 R45/R46）：
   * 这些键在 dispatch / WorldParams 里被读取，但 schema 缺失 → 校验阶段被丢弃，
   * 表现为「参数静默忽略」（starType、orbitAU、ledger 全是这个原因）。
   * 守护测试 `schema-coverage.mjs` 会检查「使用键 ⊆ schema 键」。
   */
  starMass: { type: 'number', description: 'world：恒星质量（太阳=1）' },
  starRadius: { type: 'number', description: 'world：恒星半径（太阳=1）' },
  starTemp: { type: 'number', description: 'world：恒星表面温度 K（换恒星类型的唯一入口，5778=太阳；4500=K 型）' },
  starClass: { type: 'string', description: 'world：光谱型（如 G2V/K5V；主序星）' },
  orbitAU: { type: 'number', description: 'world：轨道半长轴 AU' },
  eccentricity: { type: 'number', description: 'world：轨道偏心率（0–0.95）' },
  albedo: { type: 'number', description: 'world：反照率（地球 0.3）' },
  pressure: { type: 'number', description: 'world：地表气压 **Pa**（地球 101325；火星 610；不要写 atm）' },
  molarMass: { type: 'number', description: 'world：大气平均摩尔质量 g/mol' },
  gamma: { type: 'number', description: 'world：绝热指数（双原子 1.4）' },
  greenhouse: { type: 'number', description: 'world：温室增量 K（地球 33）' },
  materialStrength: { type: 'number', description: 'world：地壳材料强度 Pa（影响最大山高）' },
  materialDensity: { type: 'number', description: 'world：地壳材料密度 kg/m³' },
  hasLiquid: { type: 'boolean', description: 'world：有无液态溶剂（影响生命闸门）' },
  moonCount: { type: 'number', description: 'world：卫星数量' },
  moonMass: { type: 'number', description: 'world：卫星质量（月球=1）' },
  moonDistance: { type: 'number', description: 'world：卫星轨道距离（km）' },
  moons: { type: 'array', items: { type: 'object', additionalProperties: true }, description: 'world：多卫星 [{name,massEarth,distanceKm}]' },
  lightPollution: { type: 'number', description: 'world：光污染等级（影响观星）' },
  galaxyBand: { type: 'string', description: 'world：银河带方向' },
  dayDefinition: { type: 'string', description: 'world：一天的定义（恒星日/太阳日）' },
  meatFraction: { type: 'number', description: 'world：肉食比例 0–1（默认 0.2；1 份肉要 10 份植物，10% 法则）' },
  humanUsableNpp: { type: 'number', description: 'world：人类可占用的 NPP 比例（默认 0.1；陆地实际约 0.25）' },
  caloriesPerDay: { type: 'number', description: 'world：人均食物能量 kcal/日（默认 2000，范围 1500–4000）' },
  /** 通用别名与子命令。 */
  action: { type: 'string', description: '子动作（topology/data/astro 的 action）' },
  action2: { type: 'string', description: '子动作：workspace 的 set/list/switch/export/import；unit_custom 的 add/list/remove/check' },
  unitName: { type: 'string', description: 'unit_custom remove 要删的单位名（显示名或注册名）' },
  unit: { type: 'json', description: 'unit_custom add/check 的单位定义 {display,dimension,factor,note,baseUnit}；也可平铺 display/factor/baseUnit' },
  display: { type: 'string', description: 'unit_custom 的显示名（中文或原文，如「维尔」）' },
  factor: { type: 'number', description: 'unit_custom 的换算因子：1 个自设单位 = factor 个基准单位' },
  baseUnit: { type: 'string', description: 'unit_custom 的基准单位（不给则按量纲取 SI 基准）' },
  direction: { type: 'string', description: 'inverse/forward（依赖方向）' },
  node: { type: 'string', description: 'dependency：节点名' },
  edges: { type: 'array', items: { type: 'object', additionalProperties: true }, description: '拓扑/图：边 [{from,to,kind}]' },
  fromPoint: { type: 'json', description: 'topology avoid：起点坐标 {lat,lon}' },
  toPoint: { type: 'json', description: 'topology avoid：终点坐标 {lat,lon}' },
  obstacles: { type: 'json', description: 'topology avoid：障碍多边形数组，每个是 [[lon,lat],...] 环（可不闭合）' },
  gridKm: { type: 'number', description: 'topology avoid：栅格分辨率 km（默认 2）' },
  safetyKm: { type: 'number', description: 'topology avoid：障碍安全间距 km（默认 0）' },
  name: { type: 'string', description: '名称（data/workspace 记录名）' },
  nameContains: { type: 'string', description: 'data query：名称子串' },
  refsTo: { type: 'string', description: 'data query：谁引用了这条记录' },
  start: { type: 'number', description: '区间起点/起始年' },
  ascii: { type: 'boolean', description: 'world-map：输出 ASCII 地图（默认 true）' },
  asciiWidth: { type: 'number', description: 'world-map：ASCII 宽度（默认 120，20–240）' },
  asciiHeight: { type: 'number', description: 'world-map：ASCII 高度（默认 宽度/2，10–160）' },
  focusRegions: { type: 'json', description: 'world-map：自定义重点区域 [{name,x,y,radius,detail}]（detail=子图列数，越大越细；替代自动检测）' },
  vertical: { type: 'string', description: 'world-map：垂向多层档位 none/default/full（默认 default：地下 8 层与空中 6 层 1/4 分辨率 + 矿产标记；full 另含球壳 6 层与更高分辨率）' },
  verticalLayers: { type: 'json', description: 'world-map：垂向各层数量 {underground,air,shells}（默认 8/6/6；给 shells 即生成球壳）' },
  focusQuery: { type: 'json', description: 'world-map：局部高精度查询 {x,y,radius,zoom,layers}（给坐标就从 1024×512 锚点场按 zoom 倍重采该窗口，不重生成全图；返回 focusQuery.ascii 与地下剖面，默认 32 层）' },
  verticalPoint: { type: 'json', description: 'world-map：单点垂向查询 {x,y,layers}（返回 vertical.point：地层列岩性/深度 + 空中各层高度/压力/温度/密度）' },
  maxElevationM: { type: 'number', description: 'world-map：地形抬到海拔用的最大高程 m（默认 2500，与 grid-climate 同口径）' },
  timezoneMinutes: { type: 'integer', description: 'astro rise-set：时区偏移分钟（UTC+8=480）；不给则按经度推算' },
  earthNode: { type: 'string', description: 'world-map：真实地球历史节点（medieval / pre-ww1 / pre-ww2 / cold-war）——按真实国界填充' },
  format: { type: 'string', description: 'world-map：earthNode 的输出格式；省略=文本地图（给 AI 读），传 svg 才出矢量（体积大）' },
  layers: { type: 'json', description: 'world-map：文本图层——powers / water / terrain / elevation / all（默认 all）' },
  colorOverrides: { type: 'json', description: 'world-map：覆盖政权颜色，形如 {政权名: 颜色值}' },
  countryOverrides: { type: 'json', description: 'world-map：覆盖政权包含的国家 {政权名: [国家英文名]}（凭空换世界）' },
  earthEra: { type: 'string', description: 'world-map：预存真实地球时期（1500/1800/1900/1945/2000）——简化轮廓，非精确测绘' },
  mapModel: { type: 'string', description: 'world-map：地图模型动作 save / load / list（配合 modelName）' },
  modelName: { type: 'string', description: 'world-map：模型名（save/load 用）' },
  export: { type: 'string', description: 'world-map：导出格式 txt / md / json / svg（写到 $DSH_MATH_CALC_HOME/exports/）' },
  svgWidth: { type: 'number', description: 'world-map SVG：画布宽 px（默认 1200，200–4000）' },
  viewBox: { type: 'json', description: 'world-map SVG：视图窗口 [x0,y0,x1,y1]（网格坐标）——用于局部放大' },
  graticule: { type: 'boolean', description: 'world-map SVG：是否画经纬网格（默认 true）' },
  svgLabels: { type: 'boolean', description: 'world-map SVG：是否画国家注记与比例尺（默认 true）' },
  svgMinerals: { type: 'boolean', description: 'world-map SVG：是否画矿产点（默认 true）' },
  helpQuery: { type: 'string', description: 'help：按任务搜索' },
  preview: { type: 'boolean', description: 'constants：只算不存' },
  /** 复合子对象（各自带完整内部结构）。 */
  ledger: { type: 'json', description: 'ledger：{parts:[{name,value}], total} 或占比简写 {士:1,农:85}' },
  balance: { type: 'json', description: 'balance：{items/production, demand, unit} 收支闭合' },
  items: { type: 'json', description: 'balance 的别名：{键名:{demand,supply,unit?}}，与 balance 等价（P7）' },
  consistency: { type: 'json', description: 'consistency：{claims:[{name,value,unit}]} 同一量多处冲突' },
  interval: { type: 'json', description: 'interval：{value, low, high, note} 区间估算' },
  compare: { type: 'json', description: 'compare：多方案对比 {options:[…], criteria:[…]}' },
  feasibility: { type: 'json', description: 'feasibility：{claim, constraints} 可行性' },
  dependency: { type: 'json', description: 'dependency：{node, levels, tree} 依赖传导' },
  formulaId: { type: 'string', description: 'formula-table：公式 id' },
  tableAction: { type: 'string', description: 'formula-table：add/update/remove/enable/disable' },
  newExpression: { type: 'string', description: 'formula-table：新表达式' },
  newParams: { type: 'json', description: 'formula-table：新参数定义' },
  /** 工作区与自定义量。 */
  constantName: { type: 'string', description: 'constants：要改的常数名' },
  customAction: { type: 'string', description: 'custom：add/remove/list' },
  customConstant: { type: 'json', description: 'custom：自定义常数定义' },
  customConstantName: { type: 'string', description: 'custom：自定义常数名' },
  customFormula: { type: 'json', description: 'custom：自定义公式定义' },
  expectedDimension: { type: 'json', description: 'custom：期望量纲（校验用）' },
  useWorkspaceVariables: { type: 'boolean', description: 'workspace：让变量参与计算（默认不参与，保确定性）' },
  workspaceVariables: { type: 'json', description: 'workspace：变量表 {name:value}' },
  /**
   * 批量入口（2026-11-18 用户要求「别让 AI 一个一个调用功能」）。
   *
   * 一次工具调用提交多条，按序执行、逐条独立报错。
   * 不新增 operation：MCP 规范没有 batch，而每加一个 op 都要付 enum/help/门面三处成本。
   */
  calls: {
    type: 'array',
    items: { type: 'json', description: '{operation,...参数}；也可只写 {expression}' },
    description: '批量：一次提交多条调用（顺序执行、逐条独立报错、互不中断）。单次上限 50 条。别再逐条发工具调用。条目内不能再写 calls。',
  },
  /** 路由与耦合层（链接机制）：编排、互验、路由诊断。 */
  workflow: {
    type: 'array',
    items: { type: 'json', description: '{as, op, args?, needs?}' },
    description: 'pipeline 的步骤列表：as 是步骤名，op 是要调用的 operation，args 里可用 {{步骤.字段}} 引用前序输出；依赖自动从引用推断。前一步跑 world、后一步跑 derivation 时世界参数自动接力，不必手抄',
  },
  symbolic: { type: 'number', description: 'verify 的主值（符号解）；与 numeric 按量级分级容差比对' },
  numeric: { type: 'number', description: 'verify 的对照值（数值解）' },
  singular: { type: 'boolean', description: 'verify：含奇异点或振荡时置 true，跳过互验（不是失败）' },
  conditionNumber: { type: 'number', description: 'verify：条件数 > 1e8 时放宽相对容差到 1e-6，并在说明里标注病态' },
  magnitude: { type: 'number', description: 'verify：显式指定结果量级，覆盖「按两值较大者推断」' },
  // W13：ODE 边值/事件/特征值、FEM 网格与系数、积分方程正则化
  event: { type: 'string', description: 'ode_num events：事件表达式，如 "y-0.5"' },
  bvp: { type: 'json', description: 'ode_num bvp：{p,q,r,f,nodes,left:{type,value,alpha?},right:{...}}' },
  sl: { type: 'json', description: 'ode_num sl：{nodes,modes,p,q,w}，Dirichlet 零边界' },
  mesh: { type: 'json', description: 'fem mesh：{a,b,nodes,grading}；grading≠1 为等比网格' },
  coefficients: { type: 'json', description: 'fem coefficients：{p,q,r}（可给符号表达式如 "1+x"）' },
  exact: { type: 'json', description: 'fem error 的精确解表达式；integral_eq nystrom 的精确解数组' },
  rounds: { type: 'integer', description: 'fem adaptive：加密轮数（1..12）' },
  grading: { type: 'number', description: 'fem mesh：相邻单元长度比（默认 1）' },
  regLambda: { type: 'number', description: 'integral_eq fredholm_first：Tikhonov 正则化参数' },
  regTol: { type: 'number', description: 'integral_eq fredholm_first：TSVD 奇异值截断阈值' },
  quadWeights: { type: 'json', description: 'integral_eq：求积权重数组（默认等权 1/n）' },
  basisA: { type: 'json', description: 'integral_eq degenerate：核分解 a_k(t) 的矩阵（n×k）' },
  basisB: { type: 'json', description: 'integral_eq degenerate：核分解 b_k(s) 的矩阵（n×k）' },
  modeCount: { type: 'integer', description: 'ode_num sl：求前几个特征模态' },
  levelCount: { type: 'integer', description: 'fem error：网格加密层数' },
  baseNodes: { type: 'integer', description: 'fem error：最粗网格节点数' },
  // W14 生存/可靠性/精算：分布族与参数、竞争风险原因数、更换策略成本、MTBF 输入、偿付能力与多状态
  family: { type: 'string', description: 'survival：分布族 weibull/exponential/lognormal/loglogistic' },
  shape: { type: 'number', description: 'survival：形状参数（weibull 的 k；exponential 的 lambda）' },
  scale: { type: 'number', description: 'survival：尺度参数（weibull 的 lambda）' },
  causeCount: { type: 'integer', description: 'survival competing：竞争风险原因个数（默认取 events 最大值）' },
  costFailure: { type: 'number', description: 'survival replacement：一次失效更换成本' },
  costPreventive: { type: 'number', description: 'survival replacement：一次预防更换成本' },
  mttr: { type: 'number', description: 'survival mtbf：平均修复时间（求可用度）' },
  timeAt: { type: 'number', description: 'survival mtbf 求 R(t) / actuarial multistate 的时点（默认 1）' },
  assets: { type: 'number', description: 'actuarial solvency：资产' },
  liabilities: { type: 'number', description: 'actuarial solvency：负债现值' },
  liabVol: { type: 'number', description: 'actuarial solvency：负债一年波动标准差' },
  confidence: { type: 'number', description: 'actuarial solvency / finance:risk 的置信水平（risk 默认 0.95）' },
  stateNames: { type: 'json', description: 'actuarial multistate：状态名数组（默认 S0..Sn）' },
  transRates: { type: 'json', description: 'actuarial multistate：转移强度方阵，对角线可省（按行和 0 自动补）' },
  // W15 表示论/李理论/微分几何：特征标表阶数、表示分拆、自旋、测地线初速、向量场分量、1-形式
  symmetricOrder: { type: 'integer', description: 'grouprep characters：对称群阶数 n（2..8）' },
  parts: { type: 'json', description: 'grouprep decompose/induced/schur：表示的分拆（如 [2,1]）' },
  lambda: { type: 'json', description: 'grouprep tensor：第一个表示的分拆' },
  mu: { type: 'json', description: 'grouprep tensor：第二个表示的分拆' },
  j: { type: 'number', description: 'lie casimir：su(2) 自旋，可给 0.5 这类半整数' },
  velocity: { type: 'json', description: 'diffgeom geodesic：初始速度分量（与 point 同维）' },
  fieldX: { type: 'json', description: 'diffgeom liederiv/tensorfield：向量场 X 的分量表达式' },
  fieldY: { type: 'json', description: 'diffgeom liederiv/tensorfield：向量场 Y 的分量表达式' },
  form: { type: 'json', description: 'diffgeom forms：1-形式的分量表达式' },
  // W16 拓扑/范畴/格论/泛函分析/理想与 p-进
  cells: { type: 'array', items: { type: 'integer' }, description: 'homology cw：各维胞腔个数，如 [1,2,1]（环面）' },
  boundaryMaps: { type: 'json', description: 'homology chain：边界矩阵序列，d_k 为 [[列下标...],..]' },
  maxDistance: { type: 'number', description: 'homology persistent：Rips 过滤的半径上限' },
  poset: { type: 'json', description: 'order：{elements:[..],relations:[[i,j],..]}，i≤j 表示第 i 个不大于第 j 个' },
  posetA: { type: 'json', description: 'order galois：左侧偏序 {elements,relations}' },
  posetB: { type: 'json', description: 'order galois：右侧偏序 {elements,relations}' },
  fMap: { type: 'json', description: 'order galois：f 的取值表，fMap[i] 是 A 中第 i 个元素的像下标' },
  gMap: { type: 'json', description: 'order galois：g 的取值表，gMap[j] 是 B 中第 j 个元素的像下标' },
  functorObjects: { type: 'json', description: 'category functor：{源对象:目标对象}' },
  functorMorphisms: { type: 'json', description: 'category functor：{源态射:目标态射}' },
  targetMorphisms: { type: 'json', description: 'category functor/natural：目标范畴的 [{name,from,to},..]' },
  targetComposition: { type: 'json', description: 'category functor/natural：目标范畴复合 [f,g,h] 表示 h=g∘f' },
  functors: { type: 'json', description: 'category natural：两个函子 [{name,objects,morphisms},..]' },
  components: { type: 'json', description: 'category natural：分量的名字 {源对象:分量态射名}' },
  diagram: { type: 'json', description: 'category limit：图示 {objects:[{name,size}],morphisms:[{from,to,map}]}' },
  wordA: { type: 'string', description: 'category word：第一个词（生成元的拼接，如 ab）' },
  wordB: { type: 'string', description: 'category word：第二个词' },
  maxWordLength: { type: 'integer', description: 'category word：双向 BFS 的词长上限（默认 8，≤20）' },
  monadMap: { type: 'json', description: 'category monad：{kind:power 或 maybe, size:n}，如 {kind:power,size:3}' },
  vectors: { type: 'json', description: 'operator hilbert：向量组，每个元素是一个向量' },
  dualVector: { type: 'json', description: 'operator hilbert/dual：被投影或对偶作用的向量' },
  idealGenerators: { type: 'json', description: 'algebra ideal：理想生成元的表达式数组' },
  idealA: { type: 'json', description: 'algebra ideal_sum/intersection/product：第一个理想的生成元' },
  idealB: { type: 'json', description: 'algebra ideal_sum/intersection/product：第二个理想的生成元' },
  member: { type: 'string', description: 'algebra ideal_member：要判定是否属于理想的元素表达式' },
  rational: { type: 'string', description: 'numberfield local：有理数（如 "5/8"），用于 p-进赋值' },
  character: { type: 'json', description: 'numberfield lfunction：Dirichlet 特征值表 χ(1..n)' },
  s: { type: 'number', description: 'numberfield lfunction：L 函数的自变量 s（须 >1）' },
  terms: { type: 'integer', description: 'numberfield lfunction：级数求和项数（默认 2000）' },
  seriesLength: { type: 'integer', description: 'numberfield local：p-进展开的位数（默认 8）' },
  localDegree: { type: 'integer', description: 'numberfield local：剩余域扩张次数（默认 1）' },
  span: { type: 'number', description: 'fractal：曼德博/朱利亚集的采样跨度（默认 3）' },
  width: { type: 'integer', description: 'fractal：逃逸时间网格的宽度（默认 41）' },
  height: { type: 'integer', description: 'fractal：逃逸时间网格的高度（默认等于宽度）' },
  centerReal: { type: 'number', description: 'fractal：网格中心点的实部（默认 0）' },
  centerImag: { type: 'number', description: 'fractal：网格中心点的虚部（默认 0）' },
  cReal: { type: 'number', description: 'fractal:julia 的 Julia 常数实部' },
  cImag: { type: 'number', description: 'fractal:julia 的 Julia 常数虚部' },
  keyHex: { type: 'string', description: 'crypto:aes 密钥（16/24/32 字节十六进制）' },
  plainHex: { type: 'string', description: 'crypto:aes 明文块（16 字节十六进制）' },
  cipherHex: { type: 'string', description: 'crypto:aes 密文块（16 字节十六进制）' },
  taps: { type: 'array', items: { type: 'integer' }, description: 'info:convcode 生成多项式（八进制，缺省 [7,5]）' },
  errors: { type: 'array', items: { type: 'integer' }, description: 'info 纠错类 op 的注入错误位置下标' },
  basis: { type: 'string', description: 'wavelet:cwt 的母小波（morlet/mexh/dog）' },
  scales: { type: 'array', items: { type: 'number' }, description: 'wavelet:cwt 的尺度序列（缺省 [1,2,4,8,16]）' },
  perplexity: { type: 'number', description: 'ml:tsne 的困惑度（默认 10）' },
  frames: { type: 'integer', description: 'plot:animation 的帧数（默认 12）' },
  nodeLabels: { type: 'array', items: { type: 'string' }, description: 'plot:network 的节点名列表（planarity 同用）' },
  links: { type: 'json', description: 'plot:network 或 graph_alg:planarity 的边（[[a,b],…] 或 [{from,to},…]）' },
  coupling: { type: 'json', description: 'fem2d:coupled 的耦合配置对象（conductivity/source/left/right/expansion/elasticModulus/referenceTemperature/fixedEnds）' },
  message: { type: 'json', description: 'info:rscode 的原始消息（整数数组或十六进制字符串）' },
  nsym: { type: 'integer', description: 'info:rscode 的校验符号个数（2-32 的偶数）' },
  errorValues: { type: 'array', items: { type: 'integer' }, description: 'info:rscode 注入错误的幅值（缺省全 1）' },
} as const

/**
 * 参数名白名单（模块级常量）。
 *
 * 原实现写在 `execute` 里：`new Set(Object.keys(PARAMETER_SPEC))` ——
 * 每次调用都重新枚举 686 个键并建 Set，实测 cpu-prof 里
 * `execute@lib/tool.js` 自耗时占 18%（这部分就是它 + 后续字符串拼接）。
 * 参数表在模块加载后就不再变，提到模块级建一次即可。
 */
const KNOWN_PARAM_KEYS: ReadonlySet<string> = new Set(Object.keys(PARAMETER_SPEC))

/** 插件名。 */
const PLUGIN_NAME = 'dsh-math-calculator'

/** 工具名。 */
export const TOOL_NAME = 'math_execute'

/**
 * 数学执行工具。
 *
 * ## execute 的顺序
 *
 * 1. 解析 operation（缺省 auto）；
 * 2. 具名 operation 且已迁移 → 走新实现；
 * 3. 其它（含 auto）→ 老入口；
 * 4. 任何异常都翻译成结构化错误（不吞）。
 */
const baseTool = defineTool({
  name: TOOL_NAME,
  description: TOOL_DESCRIPTION,
  parameters: PARAMETER_SPEC,
  output: { schema: OUTPUT_SCHEMA, render: (_args: unknown, value: unknown) => renderResult(value) },
  execute: async (args: Record<string, unknown>, _exec: unknown) => {
    /**
     * displayPrecision 越界钳制并说明（T8-D04a）。
     *
     * 旧行为是「传 -1 静默按 8 位」——调用方以为生效了。
     * 现在钳到 0–64，并把「你要的 -1 已被钳成 0」写进 notice。
     */
    let clampNotice: string | undefined
    if (typeof args['displayPrecision'] === 'number') {
      const requested = Math.round(args['displayPrecision'])
      if (requested < 0 || requested > 64) {
        const clamped = Math.min(64, Math.max(0, requested))
        clampNotice = 'displayPrecision 只接受 0–64（收到 ' + requested + '），已按 ' + clamped + ' 位显示。'
        args = { ...args, displayPrecision: clamped }
      }
    }
    const operation = typeof args['operation'] === 'string' && args['operation'].trim() !== '' ? args['operation'].trim() : 'auto'
    /** auto 时对外报出实际执行的 operation（与老入口一致）。 */
    const expressionText = typeof args['expression'] === 'string' ? args['expression'] : ''
    const resolvedOperation =
      operation === 'auto'
        ? expressionText.includes('=') && !expressionText.includes('>') && !expressionText.includes('<')
          ? 'solve'
          : Array.isArray(args['matrix'])
            ? 'matrix'
            : 'evaluate'
        : operation
    try {
      {
        /** document 是异步的（PDF 解析）；同步实现返回对象，await 解开两者都兼容。 */
        const migrated = await Promise.resolve(dispatchNew(operation, args))
        if (migrated !== null) {
          return {
            ok: true,
            operation: resolvedOperation,
            input: typeof args['expression'] === 'string' ? (args['expression'] as string) : '',
            result: migrated.result,
            precision: typeof args['precision'] === 'number' ? (args['precision'] as number) : 64,
            value: toJsonValue(migrated.value) as JsonValue,
            ...(() => {
              /**
               * 意图路由提示：只在「通用入口 + 内容像别的需求」时出现。
               * 修复：`suggestOperation` 之前是死代码，从未被调用。
               */
              const routing = suggestOperation(typeof args['expression'] === 'string' ? (args['expression'] as string) : '', resolvedOperation)
              const routeNotice = routing !== undefined ? '【可能用错入口】' + routing : undefined
              const merged = [clampNotice, migrated.notice, routeNotice].filter((item): item is string => typeof item === 'string' && item !== '')
              return merged.length > 0 ? { notice: merged.join('\n') } : {}
            })(),
          } satisfies MathResult
        }
      }
      if (legacyRunner === null) {
        throw new Error(PLUGIN_NAME + ': 老入口未绑定（bindLegacy 未调用）')
      }
      const legacy = legacyRunner(args)
      return clampNotice === undefined
        ? legacy
        : { ...legacy, notice: legacy.notice !== undefined && legacy.notice !== '' ? legacy.notice + '\n' + clampNotice : clampNotice }
    } catch (error) {
      /**
       * ## 先认新入口的 CalcError
       *
       * 新实现的错误自带 `type`（ErrorType 联合）与 `hint`，直接透传即可。
       * 交给老 translateError 会被它当成未知异常、回落成 internal——
       * 那会让「缺参数」看起来像工具 bug（反馈包 T7-N8 报过的正是这一类）。
       * 只有不带 type 的异常（库抛的、内部 bug）才交老翻译器。
       */
      /**
       * 复合单位最后一层兜底：mathjs 不认的上标写法（`kg/m³`）交给 UCUM。
       *
       * 为什么放在这里而不是只放 evaluateOne：
       * 真实错误可能来自 unit 解析的任意一层（归一化、歧义修正…）；
       * 在出口统一拦一次，比在每层各放一次稳。
       */
      const expressionText = typeof args['expression'] === 'string' ? (args['expression'] as string) : ''
      const pipeline = expressionText !== '' ? tryUnitPipeline(expressionText) : null
      if (pipeline !== null && pipeline.ok && pipeline.value !== null) {
        return {
          ok: true,
          operation,
          input: expressionText,
          result: pipeline.text,
          precision: typeof args['precision'] === 'number' ? (args['precision'] as number) : 64,
          value: pipeline.value,
          notice: '单位管道：' + pipeline.message + '（' + pipeline.steps.join('；') + '）',
        }
      }
      const typed = error !== null && typeof error === 'object' && typeof (error as { type?: unknown }).type === 'string'
      const direct = typed
        ? {
            type: (error as { type: string }).type,
            message: error instanceof Error ? error.message : String(error),
            ...(typeof (error as { hint?: unknown }).hint === 'string' ? { hint: (error as { hint: string }).hint } : {}),
          }
        : null
      const rawMessage = error instanceof Error ? error.message : String(error)
      /** 语法错误不能当 internal：mathjs 的 Value expected / Unexpected 都是输入问题。 */
      const syntaxLike = /value expected|syntax error|unexpected|unexpected end of expression|parenthesis/i.test(rawMessage)
      const translated = direct ?? (errorTranslator !== null ? errorTranslator(error, 'internal', typeof args['expression'] === 'string' ? (args['expression'] as string) : '') : null)
      const baseType = translated?.type ?? (syntaxLike ? 'syntax' : 'internal')
      const message = translated?.message ?? (error instanceof Error ? error.message : String(error))
      /**
       * 意图路由（错误路径）：
       * `x^2-4=0` 这类「其实是方程」的输入会抛 internal/syntax，
       * 旧版只给原始报错，模型看不出「该换 operation」。这里补一条可执行建议。
       */
      const routing = suggestOperation(expressionText, operation)
      /** 「= 被当赋值」这类靠猜的报错，改判成 invalid_argument（输入问题，不是工具 bug）。 */
      const assignLike = /invalid left hand side of assignment|unexpected end of expression/i.test(message)
      const type = baseType === 'internal' && (routing !== undefined || assignLike) ? 'invalid_argument' : baseType
      const routeHint = routing ?? (assignLike ? '看起来像方程但 evaluate 把 = 当赋值了，用 operation:"solve"。' : undefined)
      const hint = routeHint !== undefined ? (translated?.hint !== undefined ? translated.hint + ' ｜ ' + routeHint : routeHint) : translated?.hint
      return {
        ok: false,
        operation,
        input: expressionText,
        result: '错误[' + type + ']: ' + message + (routeHint !== undefined ? '\n提示：' + routeHint : ''),
        precision: typeof args['precision'] === 'number' ? (args['precision'] as number) : 64,
        error: { type, message, ...(hint !== undefined ? { hint } : {}) },
      } satisfies MathResult
    } finally {
      void toolContext
    }
  },
})

/**
 * 工具导出：包一层，把 schema 校验错误也转成结构化结果。
 *
 * 不包的话，`operation` 不在 enum 里时宿主收到的是 **THROW**，
 * 反馈报告里「73% 错误不可解析」有一类就是这种。
 */

/**
 * 递归删除值为 undefined 的键（数组里的 undefined 转 null）。
 *
 * 宿主校验要求「无损 JSON」：undefined 不是 JSON 值，会让整个输出被判非法。
 *
 * @param value - 任意值
 * @returns 清理后的副本
 */
function stripUndefined(value: unknown): unknown {
  if (Array.isArray(value)) return value.map((item) => (item === undefined ? null : stripUndefined(item)))
  if (value !== null && typeof value === 'object') {
    const out: Record<string, unknown> = {}
    for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
      if (item === undefined) continue
      out[key] = stripUndefined(item)
    }
    return out
  }
  return value
}

/** 批量调用上限：再多请客户端拆批（一次结果直接进上下文）。 */
const BATCH_LIMIT = 50

/** 批量条目可继承的外层参数：只继承「显示/计算」默认值，避免 expression 之类污染每条。 */
/**
 * `calls` 条目继承的外层参数。
 *
 * 修复 2026-11-25 反馈 P0：此前只继承 precision/displayPrecision，
 * 外层 variables 丢了 → 批量算账全部报 unknown_symbol。现在 variables 也继承，
 * 且条目自带的变量会覆盖外层同名（层级：条目 > 外层）。
 */
const BATCH_INHERITED_KEYS = ['precision', 'displayPrecision', 'variables'] as const

/**
 * 执行一次 `calls` 批量。
 *
 * ## 为什么在工具参数层做，而不是新增 operation
 *
 * MCP 规范（2025-06-18 / 2025-11-25 的 schema）**没有 batch** —— 协议层只能逐次调用；
 * 模型逐条发工具调用，每条都要付一次完整 schema 与一次往返。批量放在参数层：
 * 不新增 operation（enum / help / 门面三处都不用动），一次调用即可跑完一组。
 *
 * 语义对齐 JSON-RPC 2.0 的 batch：**按数组顺序执行、逐条独立响应、一条失败不影响其它**。
 *
 * ## 三个约束
 *
 * 1. 条目不能再含 `calls`（否则无限套娃）；
 * 2. 上限 {@link BATCH_LIMIT} 条（再多请拆批，别把上下文撑爆）；
 * 3. 外层只继承 precision / displayPrecision；`saveAs` 只在条目内生效。
 *
 * @param outer - 含 calls 的原始参数
 * @param ctx - 工具上下文
 * @param self - 单条执行函数（外层包装后的 execute，复用出口清理与运行日志）
 * @returns 汇总结果：result 为分段文本，value.results 为逐条结构化结果
 */

/**
 * 批量 label 清洗：控制字符/孤立代理项移除、换行与制表压成空格、超长截断到 80 字；
 * 中文/日文/韩文/俄文/阿拉伯文/泰文/emoji/数学符号原样保留。
 */
function sanitizeLabel(raw: unknown): string {
  if (typeof raw !== 'string') return ''
  let text = raw
    .replace(/[\u0000-\u0008\u000A-\u001F\u007F]/g, ' ')
    .replace(/[\t\r]+/g, ' ')
    .replace(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/g, '')
    .replace(/(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
  if (text.length > 80) text = text.slice(0, 80) + '…'
  return text
}

async function runBatchCalls(
  outer: Record<string, unknown>,
  ctx: unknown,
  self: (args: unknown, c?: unknown) => Promise<MathResult>,
): Promise<MathResult> {
  const calls = outer['calls']
  const reject = (message: string, hint: string): MathResult => ({
    ok: false,
    operation: 'batch',
    input: '',
    result: '错误[invalid_argument]: ' + message,
    precision: 64,
    error: { type: 'invalid_argument', message, hint },
  })
  if (!Array.isArray(calls)) {
    return reject('calls 必须是数组', '形如 calls:[{operation:"units", unitFrom:"摄氏度", unitTo:"degF"}]')
  }
  if (calls.length === 0) {
    return reject('calls 为空', '至少给一条；单条调用请直接写参数，不要用 calls')
  }
  if (calls.length > BATCH_LIMIT) {
    return reject(
      'calls 一次最多 ' + BATCH_LIMIT + ' 条（收到 ' + calls.length + ' 条）',
      '拆成两批，或改用 expressions / formulas 这类专用批量参数',
    )
  }

  const inherited: Record<string, unknown> = {}
  for (const key of BATCH_INHERITED_KEYS) {
    if (outer[key] !== undefined) inherited[key] = outer[key]
  }
  /** 外层 variables 对象：条目自带变量时按合并（条目优先），不整块覆盖。 */
  const outerVariables = outer['variables'] !== null && typeof outer['variables'] === 'object' && !Array.isArray(outer['variables']) ? (outer['variables'] as Record<string, unknown>) : undefined

  const records: Array<Record<string, unknown>> = []
  let succeeded = 0
  let failed = 0
  for (let index = 0; index < calls.length; index += 1) {
    const raw = calls[index]
    const item = raw !== null && typeof raw === 'object' && !Array.isArray(raw) ? (raw as Record<string, unknown>) : null
    /**
     * 两类条目在本地直接判失败，不进入执行：
     * 非对象（无法解读），嵌套 calls（无限套娃，且外层汇总会失真）。
     */
    if (item === null || item['calls'] !== undefined) {
      const message = item === null ? '第 ' + (index + 1) + ' 条不是对象' : '第 ' + (index + 1) + ' 条不能再嵌套 calls'
      failed += 1
      records.push({
        index: index + 1,
        operation: 'invalid',
        ok: false,
        input: '',
        result: '错误[invalid_argument]: ' + message,
        precision: 64,
        error: { type: 'invalid_argument', message },
      })
      continue
    }
    /**
     * operation 合法性在这里先查：条目参数不走宿主 schema 校验，
     * 不查的话未知 op 会落进老入口翻译成 internal（看起来像工具 bug）。
     */
    const declared = typeof item['operation'] === 'string' ? (item['operation'] as string).trim() : ''
    /**
     * 条目缺 operation：**不再静默落进 auto**。
     *
     * 实测反馈：批量里按单条的写法给 `{op:"units",unitValue:…}`。`op` 不是 operation 的别名
     * （它是内核子动作），于是这一条被当成 auto 执行，报「auto 需要 expression」——
     * 错误信息与真实原因（没写 operation）毫不相干，调用方只能瞎猜。
     */
    if (declared === '') {
      const message = '第 ' + (index + 1) + ' 条没写 operation'
      failed += 1
      records.push({
        index: index + 1,
        operation: 'invalid',
        ok: false,
        input: '',
        result: '错误[missing_params]: ' + message,
        precision: 64,
        error: {
          type: 'missing_params',
          message,
          hint: '批量条目必须显式写 operation，例如 {operation:"units", unitFrom:"km", unitTo:"m"}；`op` 是内核子动作，不是操作名。',
        },
      })
      continue
    }
    if (!(MIGRATED_OPERATIONS as readonly string[]).includes(declared)) {
      const message = '不认识第 ' + (index + 1) + ' 条的 operation「' + declared + '」'
      failed += 1
      records.push({
        index: index + 1,
        operation: declared,
        ok: false,
        input: '',
        result: '错误[invalid_argument]: ' + message,
        precision: 64,
        error: { type: 'invalid_argument', message, hint: 'operation 见工具 schema 的 enum，或先调 {operation:"help"}' },
      })
      continue
    }
    const merged = { ...inherited, ...item }
    /** variables 逐键合并：条目优先（否则条目再传一个变量就丢掉外层的其余变量）。 */
    if (outerVariables !== undefined) {
      const itemVariables = item['variables'] !== null && typeof item['variables'] === 'object' && !Array.isArray(item['variables']) ? (item['variables'] as Record<string, unknown>) : undefined
      merged['variables'] = itemVariables !== undefined ? { ...outerVariables, ...itemVariables } : { ...outerVariables }
    }
    let one: MathResult
    try {
      one = await self(merged, ctx)
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      one = {
        ok: false,
        operation: declared !== '' ? declared : 'unknown',
        input: typeof item['expression'] === 'string' ? (item['expression'] as string) : '',
        result: '错误[internal]: ' + message,
        precision: 64,
        error: { type: 'internal', message },
      }
    }
    if (one.ok === true) succeeded += 1
    else failed += 1
    const cleanLabel = sanitizeLabel(item['label'])
    records.push({
      index: index + 1,
      ...(cleanLabel !== '' ? { label: cleanLabel } : {}),
      operation: one.operation,
      ok: one.ok,
      input: one.input,
      result: one.result,
      precision: one.precision,
      ...(one.value !== undefined ? { value: one.value } : {}),
      ...(one.notice !== undefined ? { notice: one.notice } : {}),
      ...(one.error !== undefined ? { error: one.error } : {}),
    })
  }

  const lines: string[] = ['═══ 批量调用（' + calls.length + ' 条）：成功 ' + succeeded + '，失败 ' + failed + ' ═══']
  for (const record of records) {
    const okEntry = record['ok'] === true
    const error = record['error'] as { type?: string; message?: string; hint?: string } | undefined
    lines.push('')
    const recordLabel = typeof record['label'] === 'string' && record['label'] !== '' ? '（' + record['label'] + '）' : ''
    lines.push('── [' + String(record['index']) + '] ' + String(record['operation']) + recordLabel + (okEntry ? '' : ' ✗ ' + (error?.type ?? 'error')) + ' ──')
    lines.push(
      okEntry
        ? String(record['result'])
        : '错误[' + (error?.type ?? 'error') + ']: ' + (error?.message ?? '未知错误') + (error?.hint !== undefined ? '\n提示: ' + error.hint : ''),
    )
    /** 条目自己的 notice 跟结果一起给（与单条渲染同格式），否则「地球标定」这类限定会丢。 */
    const entryNotice = record['notice']
    if (okEntry && typeof entryNotice === 'string' && entryNotice !== '') lines.push('（' + entryNotice + '）')
  }

  const noticeParts: string[] = []
  /**
   * 外层同时写了 operation 是常见误用（以为「批量默认 operation」）。
   * 不提示的话，调用方会以为它生效了，实际每条按自己的 operation 跑。
   */
  if (typeof outer['operation'] === 'string' && outer['operation'].trim() !== '' && outer['operation'].trim() !== 'auto') {
    noticeParts.push('外层 operation「' + outer['operation'] + '」已忽略：批量按每条自己的 operation 执行。')
  }
  if (failed > 0) {
    noticeParts.push('批量：' + succeeded + ' 条成功、' + failed + ' 条失败；失败条目已逐条标注，未中断后续。')
  }
  if (typeof outer['saveAs'] === 'string' && (outer['saveAs'] as string).trim() !== '') {
    noticeParts.push('外层 saveAs 已忽略：批量请把 saveAs 写进具体条目。')
  }

  return {
    ok: failed === 0,
    operation: 'batch',
    input: 'calls[' + calls.length + ']',
    result: lines.join('\n'),
    precision: typeof outer['precision'] === 'number' ? (outer['precision'] as number) : 64,
    value: { results: records } as JsonValue,
    ...(failed > 0 ? { partial: true } : {}),
    failed,
    succeeded,
    ...(noticeParts.length > 0 ? { notice: noticeParts.join('\n') } : {}),
  }
}

/**
 * 对外的工具定义（在 baseTool 外包一层：出口清理、未知参数提示、自动入库、运行日志）。
 */
export const mathExecuteTool = {
  ...baseTool,
  execute: async (args: unknown, ctx?: unknown): Promise<MathResult> => {
    const startedAt = Date.now()
    let result: MathResult
    try {
      const rawForBatch = (args ?? {}) as Record<string, unknown>
      if (Array.isArray(rawForBatch['calls'])) {
        /** 每条递归走本函数：复用出口清理、未知参数提示、条目级 saveAs 与运行日志。 */
        result = await runBatchCalls(rawForBatch, ctx, (item, subCtx) => mathExecuteTool.execute(item, subCtx))
      } else {
        result = (await (baseTool as { execute: (a: unknown, c?: unknown) => Promise<MathResult> }).execute(args, ctx)) as MathResult
      }
    } catch (error) {
      const name = error !== null && typeof error === 'object' ? (error as { name?: string }).name : ''
      const code = error !== null && typeof error === 'object' ? (error as { code?: string }).code : ''
      if (name !== 'ToolArgsError' && code !== 'INVALID_ARGS') throw error
      const message = error instanceof Error ? error.message : String(error)
      result = {
        ok: false,
        operation: 'unknown',
        input: '',
        result: '错误[invalid_argument]: ' + message,
        precision: 64,
        error: { type: 'invalid_argument', message, hint: '参数名或类型不对；operation 必须是已迁移的值（用 help 查），参数类型见工具 schema。' },
      }
    }
    /**
     * 出口清理：把 value 里值为 undefined 的键彻底删掉。
     *
     * 宿主用 snapshotJsonValue 校验输出，遇到 undefined 属性会抛
     * 「value is not lossless JSON」——表现为「整个工具崩了、错误还读不出」。
     * 实测 R48 的 ledger 致命错误就是这个（parts[i].note 缺省时被赋 undefined）。
     * 在出口统一清理，比在 60 多个 op 里各修一次可靠。
     *
     * ## 为什么通常是空操作（2026-12-13）
     *
     * 主通道（新实现）的值已经过 `toJsonValue`，它现在自己就丢弃 `undefined` 键、
     * 把数组里的 `undefined` 转 `null`——与这里的语义逐条相同。所以对绝大多数调用，
     * 下面这趟递归只是又走一遍同样的树（实测占该 operation 的 20%）。
     * 保留它是为了兜住不走 `toJsonValue` 的分支（单位管道、老入口、批量汇总），
     * 那些路径的值是直接拼出来的。
     *
     * 判据用 `isCleanJsonValue`——`toJsonValue` 返回的树登记在弱集合里，查一次是 O(1)，
     * 不再为「已知干净」的值走第二遍深拷贝。
     */
    if (result.value !== undefined && !isCleanJsonValue(result.value)) {
      result = { ...result, value: stripUndefined(result.value) as never }
    }
    /**
     * 未知参数提示（实测记录 R45/R46：`starType`/`starLuminosity` 等被静默丢弃，
     * 调用方以为生效了）。schema 已声明全部使用键，所以这里能安全地列出「认不出来的」。
     * 只提示不报错：拼错的参数仍可能是别的 op 的合法键。
     */
    const rawArgsUnknown = (args ?? {}) as Record<string, unknown>
    const ignoredKeys = Object.keys(rawArgsUnknown).filter((key) => !KNOWN_PARAM_KEYS.has(key) && rawArgsUnknown[key] !== undefined)
    if (ignoredKeys.length > 0) {
      const ignoredText = '这些参数名认不出来，已被忽略：' + ignoredKeys.join(', ') + '。可用参数见工具 schema，或 `{operation:"help"}` 查用法。'
      result = { ...result, notice: result.notice !== undefined && result.notice !== '' ? ignoredText + '\n' + result.notice : ignoredText }
      /**
       * §7.6：`derivation` 的未知参数提示前置到 **result 正文首行**。
       *
       * 推演调用的输出是一段长文本，参数写错时提示只落在 notice 末尾的小字里，
       * 调用方几乎看不见（实测：`derivation civilization + mapWidht/worldMap` 的
       * 提示就在 1907 字符正文之外的 notice）。这里只对 derivation 加这一份正文前缀，
       * 其它 operation 保持原样——全局塞进正文会破坏已有断言（r75 要求非 derivation
       * 的 result 不含「认不出来」）。
       */
      if (result.operation === 'derivation' && typeof result.result === 'string' && result.result.trim() !== '') {
        result = { ...result, result: ignoredText + '\n' + result.result }
      }
    }
    /** 自动入库：给 saveAs 就把结果写进统一数据层（失败不影响返回）。 */
    const rawSaveArgs = (args ?? {}) as Record<string, unknown>
    if (
      typeof rawSaveArgs['saveAs'] === 'string' &&
      (rawSaveArgs['saveAs'] as string).trim() !== '' &&
      result.ok === true &&
      !Array.isArray(rawSaveArgs['calls'])
    ) {
      try {
        const operation = String(result.operation ?? 'note')
        const kind = ['world', 'history', 'conflict', 'diverge', 'astro'].includes(operation) ? operation : 'note'
        putRecord({ kind, name: (rawSaveArgs['saveAs'] as string).trim(), tags: ['自动'], payload: result.value ?? null })
      } catch {
        /* 入库失败不影响返回 */
      }
    }
    /**
     * 性能预警（R66）：>2s 的调用不是卡死，但要在结果里说明。
     * 批量外层不重复报（各条会各自报），避免一段结果里出现 N 条同样的提示。
     */
    const elapsedMs = Date.now() - startedAt
    if (elapsedMs >= 2000 && result.ok === true && !Array.isArray(rawArgsUnknown['calls'])) {
      const timing = '本次耗时 ' + (elapsedMs / 1000).toFixed(1) + ' 秒（规模较大）；这是正常等待，不是卡死。要更快请减小规模或分批。'
      result = { ...result, notice: result.notice !== undefined && result.notice !== '' ? result.notice + '\n' + timing : timing }
    }
    /** 运行日志：成功与失败都记一条（旁路，失败不影响返回）。 */
    try {
      writeRunLog(entryFromResult((args ?? {}) as Record<string, unknown>, result, startedAt))
    } catch {
      /* 日志失败静默 */
    }
    return result
  },
}