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
  expression: { type: 'string', description: '表达式/方程/数据' },
  /** 常见别名（反馈报告：equation/equations/expr/y0/stages/raw/levels/area 都有人猜）。 */
  equation: { type: 'string', description: 'solve 的等式别名' },
  equations: { type: 'array', items: { type: 'string' }, description: 'solve 的多方程数组' },
  expr: { type: 'string', description: 'expression 别名' },
  matrixB: { type: 'json' },
  colorCount: { type: 'integer' },
  directed: { type: 'boolean' },
  matA: { type: 'json' },
  vecB: { type: 'json' },
  nodesX: { type: 'json' },
  nodesY: { type: 'json' },
  draws: { type: 'integer' },
  effect: { type: 'number' },
  power: { type: 'number' },
  pvals: { type: 'array' },
  weights: { type: 'array' },
  nLags: { type: 'integer' },
  link: { type: 'string' },
  priorA: { type: 'number' },
  priorB: { type: 'number' },
  priorMean: { type: 'number' },
  priorSd: { type: 'number' },
  sigma: { type: 'number' },
  instruments: { type: 'json' },
  horizon: { type: 'integer' },
  proportion: { type: 'number' },
  evalAt: { type: 'number' },
  seq: { type: 'json' },
  value: { type: 'string' },
  method: { type: 'string', description: '数值方法名' },
  nIter: { type: 'integer' },
  hSeq: { type: 'json' },
  errSeq: { type: 'json' },
  valSeq: { type: 'json' },
  orderP: { type: 'number' },
  tol: { type: 'number' },
  maxIter: { type: 'integer' },
  polyA: { type: 'string' },
  polyB: { type: 'string' },
  moduli: { type: 'array', items: { type: 'integer' } },
  residues: { type: 'array', items: { type: 'integer' } },
  modulus: { type: 'number' },
  phi: { type: 'number' },
  y0: { type: 'number' },
  stages: { type: 'array', items: { type: 'json' } },
  raw: { type: 'number' },
  levels: { type: 'integer' },
  area: { type: 'number' },
  kind: { type: 'string' },
  massKg: { type: 'number' },
  speedKph: { type: 'number' },
  energyJ: { type: 'number' },
  energyPerKmJ: { type: 'number' },
  expressions: { type: 'array', items: { type: 'json' }, description: '批量求值，逐条独立报错（条目写 {label?, expr, sanity?}；键是 expr，写 expression 也认）' },
  terse: { type: 'boolean' },
  variables: { type: 'object', additionalProperties: true },
  operation: {
    type: 'string',
    /**
     * enum 让调用方一眼看到有哪些 operation（不用先查 help）。
     * 与 dispatch 的 MIGRATED_OPERATIONS 同源，避免两处清单漂移。
     */
    enum: [...new Set([...MIGRATED_OPERATIONS, 'auto'])],
    description: '默认 auto；也可指定具体 op 名' },
  op: { type: 'string', description: '门面 op 的具体子命令' },
  variable: { type: 'string' },
  precision: { type: 'integer', description: '计算精度' },
  displayPrecision: { type: 'integer', description: '显示小数位' },
  matrix: { type: 'json' },
  vector: { type: 'json' },
  data: { type: 'array', items: { type: 'number' } },
  dataY: { type: 'array', items: { type: 'number' } },
  distribution: { type: 'string', description: '分布名' },
  params: { type: 'json', description: '公式/分布参数' },
  x: { type: 'number' },
  degree: { type: 'integer' },
  formula: { type: 'string', description: '公式 id 或名称' },
  solveFor: { type: 'string' },
  targetValue: { type: 'number' },
  solveRange: { type: 'object', additionalProperties: true },
  formulaGraph: { type: 'boolean' },
  webDepth: { type: 'number' },
  webDirection: { type: 'string' },
  webLimit: { type: 'number' },
  dedupThreshold: { type: 'number' },
  dedupIds: { type: 'array', items: { type: 'string' } },
  webContext: { type: 'boolean' },
  neighbors: { type: 'boolean' },
  formulaFocus: { type: 'string' },
  formulas: { type: 'array', items: { type: 'json', description: '批量公式调用' }, description: '批量调公式' },
  overrides: { type: 'object', additionalProperties: true, description: '公式参数覆盖' },
  query: { type: 'string', description: '检索词' },
  recurrence: { type: 'string' },
  periods: { type: 'integer' },
  initial: { type: 'json' },
  from: { type: 'json' },
  to: { type: 'json' },
  steps: { type: 'integer' },
  samples: { type: 'integer' },
  at: { type: 'array', items: { type: 'number' } },
  /**
   * 本地内核（kernel operation）的参数。
   *
   * 这些键不登记进 PARAMETER_SPEC 的话，tool 层会把它们当「认不出来的参数」
   * 写进 notice —— 每次 kernel 调用都带一句误导提示（实测）。
   */
  verb: { type: 'string' },
  capability: {
    type: 'string',
    description: '内核能力名' },
  bandwidth: { type: 'number' },
  iterations: { type: 'integer' },
  order: { type: 'integer' },
  var: { type: 'string' },
  vars: { type: 'array', items: { type: 'string' } },
  bounds: { type: 'json' },
  maximize: { type: 'boolean' },
  bracket: { type: 'json' },
  n: { type: 'integer' },
  k: { type: 'integer' },
  y: { type: 'number' },
  transition: { type: 'json' },
  points: { type: 'json' },
  polygonA: { type: 'json' },
  polygonB: { type: 'json' },
  polygonSet: { type: 'json' },
  segmentA: { type: 'json' },
  segmentB: { type: 'json' },
  sizes: { type: 'array', items: { type: 'number' } },
  output: { type: 'array', items: { type: 'number' } },
  input: { type: 'array', items: { type: 'number' } },
  tensor: { type: 'json' },
  rank: { type: 'integer' },
  signal: { type: 'array', items: { type: 'number' } },
  dictionary: { type: 'json' },
  sparsity: { type: 'integer' },
  kernel: { type: 'json' },
  rhs: { type: 'array', items: { type: 'number' } },
  nodes: { type: 'integer' },
  a: { type: 'json' },
  b: { type: 'json' },
  c: { type: 'json' },
  alpha: { type: 'number' },
  elements: { type: 'array', items: { type: 'string' } },
  relations: { type: 'json' },
  // ── 内核扩展能力（M7–M10）的参数 ──
  observations: { type: 'array', items: { type: 'number' } },
  x0: { type: 'number' },
  p0: { type: 'number' },
  q: { type: 'number' },
  r: { type: 'number' },
  h: { type: 'number' },
  step_size: { type: 'number' },
  burn: { type: 'integer' },
  queryPoint: { type: 'json' },
  binCount: { type: 'integer' },
  weightMode: { type: 'string', description: "kriging:moran 的权重：inverse（反距离，缺省）/binary" },
  lags: { type: 'json' },
  // ── W17 信号与信息论：窗函数 / 频响 / PID 整定 / KL / 纠错码 / Huffman / 率失真 ──
  windowName: { type: 'string' },
  windowParam: { type: 'number' },
  frequencies: { type: 'json' },
  d: { type: 'number' },
  ku: { type: 'number' },
  tu: { type: 'number' },
  qProbabilities: { type: 'json' },
  bits: { type: 'array', items: { type: 'integer' } },
  symbols: { type: 'json' },
  freqs: { type: 'json' },
  distortion: { type: 'number' },
  sourceVar: { type: 'number' },
  // W18 博弈、金融与密码
  lorenzSigma: { type: 'number' },
  lorenzRho: { type: 'number' },
  lorenzBeta: { type: 'number' },
  section: { type: 'number' },
  players: { type: 'json' },
  coalitionValues: { type: 'json' },
  piles: { type: 'array', items: { type: 'integer' } },
  simulations: { type: 'integer' },
  sdeType: { type: 'string' },
  rateModel: { type: 'string' },
  speed: { type: 'number' },
  longRate: { type: 'number' },
  optionType: { type: 'string' },
  riskHorizon: { type: 'number' },
  privateA: { type: 'number' },
  privateB: { type: 'number' },
  drift: { type: 'number' },
  // W19 其余小项：区间/进制/舍入、模糊关系与粗糙集、因果 DAG 与匹配、分形与 L 系统
  intervalA: { type: 'json' },
  intervalB: { type: 'json' },
  valueText: { type: 'string' },
  fromBase: { type: 'integer' },
  toBase: { type: 'integer' },
  digits: { type: 'integer' },
  roundMode: { type: 'string' },
  relationA: { type: 'json' },
  relationB: { type: 'json' },
  ruleStrengths: { type: 'json' },
  ruleCenters: { type: 'json' },
  equivalence: { type: 'json' },
  targetSet: { type: 'json' },
  decisionTable: { type: 'json' },
  outcomes: { type: 'json' },
  treatment: { type: 'string' },
  outcome: { type: 'string' },
  treatmentBinary: { type: 'json' },
  runningX: { type: 'json' },
  runningY: { type: 'json' },
  refutations: { type: 'integer' },
  ratios: { type: 'json' },
  transforms: { type: 'json' },
  axiom: { type: 'string' },
  rules: { type: 'json' },
  dist: { type: 'string' },
  ultimateGain: { type: 'number' },
  ultimatePeriod: { type: 'number' },
  // ── W10 机器学习扩 op / 张量分解 / 压缩感知的参数 ──
  folds: { type: 'integer' },
  startPoint: { type: 'json' },
  ridgeLambda: { type: 'number' },
  ranks: { type: 'json' },
  maxRank: { type: 'integer' },
  tolerance: { type: 'number' },
  tensorA: { type: 'json' },
  tensorB: { type: 'json' },
  modes: { type: 'json' },
  atoms: { type: 'integer' },
  trials: { type: 'integer' },
  delta: { type: 'number' },
  cost: { type: 'json' },
  intVars: { type: 'json' },
  ineqMatrix: { type: 'json' },
  ineqVector: { type: 'json' },
  eqMatrix: { type: 'json' },
  eqVector: { type: 'json' },
  objectives: { type: 'json' },
  paretoSamples: { type: 'integer' },
  jobDurations: { type: 'json' },
  secondDurations: { type: 'json' },
  dueDates: { type: 'json' },
  machines: { type: 'integer' },
  domains: { type: 'json' },
  cspConstraints: { type: 'json' },
  stateGain: { type: 'number' },
  inputGain: { type: 'number' },
  rho: { type: 'number' },
  momentum: { type: 'string' },
  controlVar: { type: 'string' },
  uMax: { type: 'number' },
  transitions: { type: 'json' },
  rewards: { type: 'json' },
  discount: { type: 'number' },
  // W11 排队论 / 卡尔曼扩 / MCMC 扩 / 系统辨识扩
  arrivalRate: { type: 'number' },
  serviceRate: { type: 'number' },
  servers: { type: 'integer' },
  stateLevel: { type: 'integer' },
  serviceCv: { type: 'number' },
  arrivalRates: { type: 'json' },
  serviceRates: { type: 'json' },
  routingMatrix: { type: 'json' },
  birthRates: { type: 'json' },
  deathRates: { type: 'json' },
  queueLength: { type: 'number' },
  responseTime: { type: 'number' },
  priorityRates: { type: 'json' },
  priorityServices: { type: 'json' },
  transitionExpr: { type: 'string' },
  observationExpr: { type: 'string' },
  ukfAlpha: { type: 'number' },
  ukfBeta: { type: 'number' },
  ukfKappa: { type: 'number' },
  particles: { type: 'integer' },
  conditionals: { type: 'json' },
  sliceWidth: { type: 'number' },
  leapfrog: { type: 'integer' },
  proposalMean: { type: 'number' },
  proposalSd: { type: 'number' },
  chains: { type: 'json' },
  na: { type: 'integer' },
  nc: { type: 'integer' },
  blockRows: { type: 'integer' },
  ranges: { type: 'json' },
  lengthScale: { type: 'number' },
  noise: { type: 'number' },
  runs: { type: 'integer' },
  centerPoints: { type: 'integer' },
  blocks: { type: 'integer' },
  values: { type: 'json' },
  dim: { type: 'integer' },
  bins: { type: 'integer' },
  model: { type: 'string' },
  sill: { type: 'number' },
  range: { type: 'number' },
  nugget: { type: 'number' },
  times: { type: 'array', items: { type: 'number' } },
  times2: { type: 'array', items: { type: 'number' } },
  events2: { type: 'array', items: { type: 'number' } },
  point: { type: 'json' },
  factors: { type: 'integer' },
  doeLevels: { type: 'integer' },
  fraction: { type: 'integer' },
  logpdf: { type: 'string' },
  clauses: { type: 'json' },
  varCount: { type: 'integer' },
  design: { type: 'json' },
  qMatrix: { type: 'json' },
  rMatrix: { type: 'json' },
  probabilities: { type: 'array', items: { type: 'number' } },
  atPoint: { type: 'json' },
  mobius: { type: 'json' },
  mapPoint: { type: 'json' },
  path: { type: 'string' },
  term: { type: 'string' },
  sets: { type: 'json' },
  targetVar: { type: 'string' },
  samplePoints: { type: 'json' },
  labels: { type: 'array', items: { type: 'number' } },
  polynomials: { type: 'json' },
  monomialOrder: { type: 'string' },
  objects: { type: 'array', items: { type: 'string' } },
  morphisms: { type: 'json' },
  composition: { type: 'json' },
  facets: { type: 'json' },
  premises: { type: 'json' },
  conclusion: { type: 'string' },
  domain: { type: 'json' },
  maxSteps: { type: 'integer' },
  proofSteps: { type: 'json' },
  generators: { type: 'json' },
  poly: { type: 'string' },
  primeP: { type: 'integer' },
  sourceNode: { type: 'integer' },
  sinkNode: { type: 'integer' },
  hessian: { type: 'json' },
  linear: { type: 'json' },
  ineq: { type: 'json' },
  ineqB: { type: 'json' },
  lower: { type: 'json' },
  dimension: { type: 'integer' },
  unitDimension: { type: 'string', description: '量纲名' },
  scramble: { type: 'boolean' },
  level: { type: 'integer' },
  covariates: { type: 'json' },
  gridN: { type: 'integer' },
  treated: { type: 'array', items: { type: 'number' } },
  control: { type: 'array', items: { type: 'number' } },
  post: { type: 'json' },
  instrument: { type: 'array', items: { type: 'number' } },
  source: { type: 'json' },
  left: { type: 'number' },
  right: { type: 'number' },
  qx: { type: 'array', items: { type: 'number' } },
  rate: { type: 'number' },
  age: { type: 'number' },
  p: { type: 'integer' },
  m: { type: 'integer' },
  e: { type: 'integer' },
  point1: { type: 'json' },
  point2: { type: 'json' },
  spot: { type: 'number' },
  strike: { type: 'number' },
  time: { type: 'number' },
  volatility: { type: 'number' },
  cashflows: { type: 'array', items: { type: 'number' } },
  payoff: { type: 'json' },
  payoff2: { type: 'json' },
  map: { type: 'string' },
  parameter: { type: 'number' },
  joint: { type: 'json' },
  error_rate: { type: 'number' },
  cutoff: { type: 'number' },
  algebra: { type: 'string' },
  metric: { type: 'json' },
  coords: { type: 'array', items: { type: 'string' } },
  groups: { type: 'array', items: { type: 'string' } },
  clauses1: { type: 'json' },
  clauses2: { type: 'json' },
  system: { type: 'object', additionalProperties: true },
  t0: { type: 'number' },
  t1: { type: 'number' },
  inverse: { type: 'boolean' },
  func: { type: 'string' },
  ci: { type: 'number' },
  world: { type: 'object', additionalProperties: true, description: '世界参数对象' },
  planetRadius: { type: 'number' },
  planetMass: { type: 'number' },
  rotationHours: { type: 'number' },
  obliquityDeg: { type: 'number' },
  terrain: { type: 'object', additionalProperties: true },
  constants: { type: 'object', additionalProperties: true },
  helpTopic: { type: 'string', description: 'help 节名' },
  derivation: { type: 'string', description: '推演子命令' },
  layer: { type: 'string' },
  claims: { type: 'json' },
  listConstraints: { type: 'boolean' },
  unitValue: { type: 'json' },
  unitFrom: { type: 'string', description: '源单位' },
  unitTo: { type: 'string', description: '目标单位' },
  customUnits: { type: 'array', items: { type: 'json' } },
  unitScales: { type: 'object', additionalProperties: true },
  bodyName: { type: 'string' },
  bodyKind: { type: 'string' },
  bodyType: { type: 'string' },
  bodyEvidence: { type: 'string' },
  bodyConstant: { type: 'string' },
  bodyFactor: { type: 'number' },
  quickFeasible: { type: 'object', additionalProperties: true },
  hierarchy: { type: 'object', additionalProperties: true },
  base: { type: 'json' },
  variant: { type: 'json' },
  dataAction: { type: 'string', enum: ['put', 'get', 'query', 'search', 'lineage', 'stats', 'export', 'import', 'compact', 'migrate'] },
  dataVersion: { type: 'integer' },
  compactThreshold: { type: 'number' },
  id: { type: 'string' },
  tags: { type: 'array', items: { type: 'string' } },
  refs: { type: 'array', items: { type: 'string' } },
  payload: { type: 'json' },
  tag: { type: 'string' },
  dataJson: { type: 'string' },
  worldTopology: { type: 'string', enum: ['sphere', 'plane'] },
  planetRadiusKm: { type: 'number' },
  mapDistance: { type: 'json' },
  climate: { type: 'boolean' },
  globalMeanK: { type: 'number' },
  greenhouseK: { type: 'number' },
  useMap: { type: 'boolean' },
  mapSeed: { type: 'number' },
  crossValues: { type: 'json' },
  mapWidth: { type: 'integer' },
  mapHeight: { type: 'integer' },
  seaLevel: { type: 'number' },
  mountainScale: { type: 'number' },
  riverCount: { type: 'number' },
  nationCount: { type: 'number' },
  mineralDensity: { type: 'number' },
  edits: { type: 'json' },
  profile: { type: 'string' },
  quick: { type: 'boolean' },
  initialPopulation: { type: 'number' },
  muPerPerson: { type: 'number' },
  checkId: { type: 'string' },
  stocks: { type: 'json' },
  flows: { type: 'json' },
  dt: { type: 'number' },
  simSteps: { type: 'number' },
  objective: { type: 'string' },
  opType: { type: 'string', enum: ['max', 'min'] },
  constraints: { type: 'json' },
  lpVariables: { type: 'json' },
  integers: { type: 'array', items: { type: 'string' } },
  actors: { type: 'array', items: { type: 'object', additionalProperties: true } },
  seed: { type: 'number' },
  randomSeed: { type: 'string' },
  currencyAction: { type: 'string' },
  currencyKind: { type: 'string' },
  currencyCode: { type: 'string' },
  label: { type: 'string' },
  count: { type: 'number' },
  min: { type: 'number' },
  max: { type: 'number' },
  integer: { type: 'boolean' },
  randomActors: { type: 'array', items: { type: 'string' } },
  randomTraits: { type: 'json' },
  algorithm: { type: 'string' },
  series: { type: 'array', items: { type: 'object', additionalProperties: true } },
  minEpochYears: { type: 'number' },
  smoothing: { type: 'number' },
  crisisDrop: { type: 'number' },
  simulate: { type: 'json' },
  historyThreshold: { type: 'number' },
  saveAs: { type: 'string' },
  target: { type: 'string', description: '目标' },
  given: { type: 'array', items: { type: 'string' } },
  maxDepth: { type: 'number' },
  astro: {
    type: 'json',
    description: '天文参数对象' },
  document: {
    type: 'json',  },
  topology: {
    type: 'json',
    description: '拓扑参数对象' },
  world_state: { type: 'object', additionalProperties: true },
  chain: { type: 'object', additionalProperties: true },
  threshold: { type: 'object', additionalProperties: true },
  scaling: { type: 'object', additionalProperties: true },
  anchor: { type: 'json' },
  text: { type: 'string' },
  keepNoise: { type: 'boolean' },
  limit: { type: 'integer', description: '条数上限' },
  events: { type: 'array', items: { type: 'json' } },
  maxSpan: { type: 'number' },
  overlapAllowed: { type: 'boolean' },
  anchorValue: { type: 'number' },
  compareFrom: { type: 'string' },
  compareTo: { type: 'string' },
  diffA: { type: 'string' },
  diffB: { type: 'string' },
  fantasyAbility: { type: 'object', additionalProperties: true },
  fantasyDemand: { type: 'number' },
  fantasyPhysical: { type: 'number' },
  fantasyBodyArea: { type: 'number' },
  lyapunov: { type: 'number' },
  observerKind: { type: 'string' },
  timelineFrom: { type: 'number' },
  timelineTo: { type: 'number' },
  timelineSteps: { type: 'integer' },
  whitepaperMode: { type: 'string' },
  traceTarget: { type: 'string' },
  costKind: { type: 'string' },
  costX: { type: 'number' },
  costY: { type: 'number' },
  costIterations: { type: 'integer' },
  costCombos: { type: 'integer' },
  costWithPipeline: { type: 'boolean' },
  inheritDerived: { type: 'string' },
  inheritBase: { type: 'string' },
  inheritCheck: { type: 'boolean' },
  inheritSync: { type: 'boolean' },
  tableNames: { type: 'array', items: { type: 'string' } },
  workspace: { type: 'string' },
  what: { type: 'string' },
  note: { type: 'string', description: '备注' },
  flipClaim: { type: 'string' },
  flipEpsilon: { type: 'number' },
  flipBase: { type: 'number' },
  /**
   * 以下为补齐项（2026-11-16 实测记录 R45/R46）：
   * 这些键在 dispatch / WorldParams 里被读取，但 schema 缺失 → 校验阶段被丢弃，
   * 表现为「参数静默忽略」（starType、orbitAU、ledger 全是这个原因）。
   * 守护测试 `schema-coverage.mjs` 会检查「使用键 ⊆ schema 键」。
   */
  starMass: { type: 'number' },
  starRadius: { type: 'number' },
  starTemp: { type: 'number' },
  starClass: { type: 'string' },
  orbitAU: { type: 'number' },
  eccentricity: { type: 'number' },
  albedo: { type: 'number' },
  pressure: { type: 'number' },
  molarMass: { type: 'number' },
  gamma: { type: 'number' },
  greenhouse: { type: 'number' },
  materialStrength: { type: 'number' },
  materialDensity: { type: 'number' },
  hasLiquid: { type: 'boolean' },
  moonCount: { type: 'number' },
  moonMass: { type: 'number' },
  moonDistance: { type: 'number' },
  moons: { type: 'array', items: { type: 'object', additionalProperties: true } },
  lightPollution: { type: 'number' },
  galaxyBand: { type: 'string' },
  dayDefinition: { type: 'string' },
  meatFraction: { type: 'number' },
  humanUsableNpp: { type: 'number' },
  caloriesPerDay: { type: 'number' },
  /** 通用别名与子命令。 */
  action: { type: 'string', description: '子动作名' },
  action2: { type: 'string', description: '第二子动作名' },
  unitName: { type: 'string' },
  unit: { type: 'json', description: '单位定义' },
  display: { type: 'string' },
  factor: { type: 'number' },
  baseUnit: { type: 'string' },
  direction: { type: 'string' },
  node: { type: 'string' },
  edges: { type: 'array', items: { type: 'object', additionalProperties: true } },
  fromPoint: { type: 'json' },
  toPoint: { type: 'json' },
  obstacles: { type: 'json' },
  gridKm: { type: 'number' },
  safetyKm: { type: 'number' },
  name: { type: 'string' },
  nameContains: { type: 'string' },
  refsTo: { type: 'string' },
  start: { type: 'number' },
  ascii: { type: 'boolean' },
  asciiWidth: { type: 'number' },
  asciiHeight: { type: 'number' },
  focusRegions: { type: 'json' },
  vertical: { type: 'string', description: 'world-map：垂向多层档位 none/default/full（默认 default：地下 8 层与空中 6 层 1/4 分辨率 + 矿产标记；full 另含球壳 6 层与更高分辨率）' },
  verticalLayers: { type: 'json', description: 'world-map：垂向各层数量 {underground,air,shells}（默认 8/6/6；给 shells 即生成球壳）' },
  focusQuery: { type: 'json', description: 'world-map：局部高精度查询 {x,y,radius,zoom,layers}（给坐标就从 1024×512 锚点场按 zoom 倍重采该窗口，不重生成全图；返回 focusQuery.ascii 与地下剖面，默认 32 层）' },
  verticalPoint: { type: 'json', description: 'world-map：单点垂向查询 {x,y,layers}（返回 vertical.point：地层列岩性/深度 + 空中各层高度/压力/温度/密度）' },
  maxElevationM: { type: 'number' },
  timezoneMinutes: { type: 'integer' },
  earthNode: { type: 'string' },
  format: { type: 'string' },
  layers: { type: 'json' },
  colorOverrides: { type: 'json' },
  countryOverrides: { type: 'json' },
  earthEra: { type: 'string' },
  mapModel: { type: 'string' },
  modelName: { type: 'string' },
  export: { type: 'string' },
  svgWidth: { type: 'number' },
  viewBox: { type: 'json' },
  graticule: { type: 'boolean' },
  svgLabels: { type: 'boolean' },
  svgMinerals: { type: 'boolean' },
  helpQuery: { type: 'string', description: 'help 检索词' },
  preview: { type: 'boolean' },
  /** 复合子对象（各自带完整内部结构）。 */
  ledger: { type: 'json' },
  balance: { type: 'json' },
  items: { type: 'json' },
  consistency: { type: 'json' },
  interval: { type: 'json' },
  compare: { type: 'json' },
  feasibility: { type: 'json' },
  dependency: { type: 'json' },
  formulaId: { type: 'string' },
  tableAction: { type: 'string' },
  newExpression: { type: 'string' },
  newParams: { type: 'json' },
  /** 工作区与自定义量。 */
  constantName: { type: 'string' },
  customAction: { type: 'string' },
  customConstant: { type: 'json' },
  customConstantName: { type: 'string' },
  customFormula: { type: 'json' },
  expectedDimension: { type: 'json' },
  useWorkspaceVariables: { type: 'boolean' },
  workspaceVariables: { type: 'json' },
  /**
   * 批量入口（2026-11-18 用户要求「别让 AI 一个一个调用功能」）。
   *
   * 一次工具调用提交多条，按序执行、逐条独立报错。
   * 不新增 operation：MCP 规范没有 batch，而每加一个 op 都要付 enum/help/门面三处成本。
   */
  calls: {
    type: 'array',
    items: { type: 'json', description: '批量求值（上限 50）' },
    description: '批量：一次提交多条调用（顺序执行、逐条独立报错、互不中断）。单次上限 50 条。别再逐条发工具调用。条目内不能再写 calls。' },
  /** 路由与耦合层（链接机制）：编排、互验、路由诊断。 */
  workflow: {
    type: 'array',
    items: { type: 'json' },
    description: 'pipeline 的步骤列表：as 是步骤名，op 是要调用的 operation，args 里可用 {{步骤.字段}} 引用前序输出；依赖自动从引用推断。前一步跑 world、后一步跑 derivation 时世界参数自动接力，不必手抄' },
  symbolic: { type: 'number' },
  numeric: { type: 'number' },
  singular: { type: 'boolean' },
  conditionNumber: { type: 'number' },
  magnitude: { type: 'number' },
  // W13：ODE 边值/事件/特征值、FEM 网格与系数、积分方程正则化
  event: { type: 'string' },
  bvp: { type: 'json' },
  sl: { type: 'json' },
  mesh: { type: 'json' },
  coefficients: { type: 'json' },
  exact: { type: 'json' },
  rounds: { type: 'integer' },
  grading: { type: 'number' },
  regLambda: { type: 'number' },
  regTol: { type: 'number' },
  quadWeights: { type: 'json' },
  basisA: { type: 'json' },
  basisB: { type: 'json' },
  modeCount: { type: 'integer' },
  levelCount: { type: 'integer' },
  baseNodes: { type: 'integer' },
  // W14 生存/可靠性/精算：分布族与参数、竞争风险原因数、更换策略成本、MTBF 输入、偿付能力与多状态
  family: { type: 'string' },
  shape: { type: 'number' },
  scale: { type: 'number' },
  causeCount: { type: 'integer' },
  costFailure: { type: 'number' },
  costPreventive: { type: 'number' },
  mttr: { type: 'number' },
  timeAt: { type: 'number' },
  assets: { type: 'number' },
  liabilities: { type: 'number' },
  liabVol: { type: 'number' },
  confidence: { type: 'number' },
  stateNames: { type: 'json' },
  transRates: { type: 'json' },
  // W15 表示论/李理论/微分几何：特征标表阶数、表示分拆、自旋、测地线初速、向量场分量、1-形式
  symmetricOrder: { type: 'integer' },
  parts: { type: 'json' },
  lambda: { type: 'json' },
  mu: { type: 'json' },
  j: { type: 'number' },
  velocity: { type: 'json' },
  fieldX: { type: 'json' },
  fieldY: { type: 'json' },
  form: { type: 'json' },
  // W16 拓扑/范畴/格论/泛函分析/理想与 p-进
  cells: { type: 'array', items: { type: 'integer' } },
  boundaryMaps: { type: 'json' },
  maxDistance: { type: 'number' },
  poset: { type: 'json' },
  posetA: { type: 'json' },
  posetB: { type: 'json' },
  fMap: { type: 'json' },
  gMap: { type: 'json' },
  functorObjects: { type: 'json' },
  functorMorphisms: { type: 'json' },
  targetMorphisms: { type: 'json' },
  targetComposition: { type: 'json' },
  functors: { type: 'json' },
  components: { type: 'json' },
  diagram: { type: 'json' },
  wordA: { type: 'string' },
  wordB: { type: 'string' },
  maxWordLength: { type: 'integer' },
  monadMap: { type: 'json' },
  vectors: { type: 'json' },
  dualVector: { type: 'json' },
  idealGenerators: { type: 'json' },
  idealA: { type: 'json' },
  idealB: { type: 'json' },
  member: { type: 'string' },
  rational: { type: 'string' },
  character: { type: 'json' },
  s: { type: 'number' },
  terms: { type: 'integer' },
  seriesLength: { type: 'integer' },
  localDegree: { type: 'integer' },
  span: { type: 'number' },
  width: { type: 'integer' },
  height: { type: 'integer' },
  centerReal: { type: 'number' },
  centerImag: { type: 'number' },
  cReal: { type: 'number' },
  cImag: { type: 'number' },
  keyHex: { type: 'string' },
  plainHex: { type: 'string' },
  cipherHex: { type: 'string' },
  taps: { type: 'array', items: { type: 'integer' } },
  errors: { type: 'array', items: { type: 'integer' } },
  basis: { type: 'string' },
  scales: { type: 'array', items: { type: 'number' } },
  perplexity: { type: 'number' },
  frames: { type: 'integer' },
  nodeLabels: { type: 'array', items: { type: 'string' } },
  links: { type: 'json' },
  coupling: { type: 'json' },
  message: { type: 'json' },
  nsym: { type: 'integer' },
  errorValues: { type: 'array', items: { type: 'integer' } } } as const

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