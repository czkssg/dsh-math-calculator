/**
 * 分发：新实现优先，未重写的 operation 交给老入口。
 *
 * ## 绞杀者模式
 *
 * 第 8 步不一次删掉老代码。每个 operation 有两个来源：
 *
 * ```
 *   新实现（src/features/*）   已通过 35 套 / 1,499 项测试
 *   老实现（src/ops/*）        仍在跑，作为未迁移功能的回退
 * ```
 *
 * `dispatchNew` 只处理**已经迁移**的 operation，返回 `null` 表示「这条还没迁」，
 * 由 tool 层交给老入口。这样切换入口时功能不缩水。
 *
 * ## 数据注入
 *
 * v3 的 feature 不自己读文件；本文件负责把 `src/data/*.json` 读进来注入。
 * lib 产物在插件根下的 lib/，所以数据目录是 `../src/data`。
 *
 * @module dsh-math-calculator/dispatch
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { num, str, bool, rec, strList } from './core/args.js'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { runWorld, type WorldOpInput } from './features/deduction/world-op.js'
import { runDerivation } from './features/deduction/derivation-op.js'
import { runBodies } from './features/deduction/bodies.js'
import { runFeasibility } from './features/deduction/feasibility-op.js'
import { runQuickFeasible } from './features/deduction/quick-feasible.js'
import { runHierarchy } from './features/deduction/hierarchy.js'
import { runWorldState } from './features/deduction/world-state.js'
import { runChain } from './features/deduction/chain.js'
import { classifyThreshold } from './features/deduction/threshold.js'
import { judgeScaling } from './features/deduction/scaling.js'
import { lookupAnchor } from './features/deduction/anchor.js'
import { runExtractNumbers } from './features/graph/extract-numbers.js'
import { runUnitsAudit } from './features/graph/units-audit.js'
import { routeCacheStats, routeDomain } from './features/routing/domain.js'
import { looksLikeProse, renderTriage, triageTask } from './triage.js'
import { dispatchType } from './features/routing/type-dispatch.js'
import { resolveSymbolic, pickSymbolic, SYMBOLIC_ROUTES } from './features/routing/symbolic.js'
import { suggestNames } from './features/registry/capabilities.js'
import { planPipeline, resolveRefs, type PipelineStep } from './features/coupling/pipeline.js'
import { verifyPair } from './features/coupling/verifier.js'
import { runTimelineCheck } from './features/graph/timeline-check.js'
import { loadStateBook, saveStateBook } from './io/state-store.js'
import { buildEngine, rebuildEngine, resolveDataHome } from './core/engine.js'
import { CalcError } from './core/errors.js'
import { evaluateBatch, evaluateOne } from './features/numeric/evaluate.js'
import { runRandom } from './features/numeric/random-op.js'
import { findRoots, solveEquation, symbolicOperation } from './features/numeric/algebra.js'
import { eigenValues, matrixProfile, solveLinearSystem } from './features/numeric/linalg.js'
import { describe, distribution, regression } from './features/numeric/stats.js'
import { solveOde, solveRecurrence } from './features/numeric/ode.js'
import { convertUnits, describeUnit, parseConversionPhrase } from './features/numeric/units.js'
import { evaluateFormula } from './features/formulas/evaluate.js'
import { solveFor } from './features/formulas/solve-for.js'
import { buildRelationIndex, relationReason, type RelationIndex } from './features/formulas/relations.js'
import { callFormula, findFormula, formulaCandidates } from './features/formulas/function.js'
import { runFormulaGraph } from './features/formulas/formula-graph.js'
import { runChainNumeric } from './features/formulas/chain-run.js'
import { runFormulaWeb, type FormulaWeb } from './features/formulas/web.js'
import { webContextOf, webContextSummary } from './features/formulas/web-context.js'
import { runTopology } from './features/topology/ops.js'
import { backtrace } from './features/formulas/backtrace.js'
import { buildEpochs, detectCrises } from './features/deduction/history.js'
import { runConflict, runConflictSeries } from './features/deduction/conflict.js'
import { runDiverge } from './features/deduction/diverge.js'
import { optimize } from './features/math/optimize.js'
import { simulateSystemDynamics } from './features/deduction/system-dynamics.js'
import { contractCompatible, KERNEL_CONTRACT, kernelCall, kernelCapabilities, kernelHealth } from './features/kernel/client.js'
import { runCrosschecks, type CrosscheckItem } from './features/graph/crosscheck.js'
import { buildWorldProfile } from './features/deduction/world-build.js'
import { generateWorldMap } from './features/deduction/world-map.js'
import { describeTerrain } from './features/topology/terrain.js'
import { migrateLegacy, queryRecordsCached, putRecord, getRecord, queryRecords, lineage, storeStats, exportRecords, importRecords, readRecordsCached, compact, getRecordVersion, searchRecords, recordId } from './features/data-store/store.js'
import { loadWorkspaceFile, saveWorkspaceFile } from './io/workspace-store.js'
import { currentWorkspace } from './features/workspace.js'
import { runAstro } from './features/deduction/astro.js'
import { runDocument } from './features/document/pdf.js'
import { tryUnitPipeline } from './core/unit-pipeline.js'
import { queryFormulas, type FormulaEntry } from './features/formulas/query.js'
import { runDedup, renderDedup } from './features/semantic/dedup.js'
import { runCurrency, type CurrencyFile } from './features/currency/currency.js'
import { renderEarthMap, type EarthMapsFile } from './features/deduction/earth-maps.js'
import { renderMapSvg } from './features/deduction/map-svg.js'
import { renderEarthNodeSvg, type BorderCountry } from './features/deduction/earth-node-svg.js'
import { renderNodeTextMap, pickNode, type HistoryNode } from './features/deduction/earth-node-map.js'
import { renderLayers, pickLayerNode, type LayerCountry, type WaterData, type TerrainRegion, type ElevationData } from './features/deduction/earth-layers.js'
import { evaluateSystem, type FormulaSystem } from './features/formulas/systems.js'
import { analyzeDependency } from './features/graph/dependency.js'
import { checkConsistency } from './features/graph/consistency.js'
import { checkLedger } from './features/graph/ledger.js'
import { comparePlans } from './features/graph/compare.js'
import { intervalOperation } from './features/graph/interval.js'
import { runConstants } from './features/deduction/constants-op.js'
import { runQuantities } from './features/numeric/quantities-op.js'
import { runBalance } from './features/graph/balance-op.js'
import { runCustom } from './features/numeric/custom-op.js'
import { opUnitCustom } from './features/numeric/unit-custom-op.js'
import { runFormulaTable } from './features/formulas/formula-table-op.js'
import { runHelp, type HelpTopic } from './features/help.js'
import { runWorkspace } from './features/workspace.js'

/** 统一的返回形状（与老 Outcome 对齐）。 */
export interface DispatchOutcome {
  result: string
  value: unknown
  notice?: string
}

/** 数据目录。 */
function dataDirectory(): string {
  return join(dirname(fileURLToPath(import.meta.url)), '..', 'src', 'data')
}

/** 读 JSON（不存在返回 null，不抛）。 */
function readJson(name: string): unknown | null {
  const path = join(dataDirectory(), name)
  if (!existsSync(path)) return null
  try {
    return JSON.parse(readFileSync(path, 'utf8'))
  } catch {
    return null
  }
}

/** 常量与光谱型等注入数据（懒加载，只读一次）。 */
const cache: Record<string, unknown> = {}
function dataOf<T>(name: string, file: string, fallback: T): T {
  if (cache[name] !== undefined) return cache[name] as T
  const raw = readJson(file)
  cache[name] = raw ?? fallback
  return cache[name] as T
}

/** constants-graph.json → name→standard。 */
function constantsTable(): Record<string, number> {
  const rows = dataOf<Array<{ name: string; standard: number }>>('constants', 'constants-graph.json', [])
  return Object.fromEntries(rows.map((row) => [row.name, row.standard]))
}

/** 参数取值。 */
function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined
}

/**
 * 尝试用新实现处理一个 operation。
 *
 * @param operation - operation 名
 * @param args - 原始参数
 * @returns 结果；未迁移返回 null
 */
/**
 * 门面分组：把 operation 收成 3 个入口（旧名仍兼容）。
 *
 * ⚠ 只放**真实 operation**（R62 审计）：早先列过 `sanity`（其实是 evaluate 的条目参数）、
 * `alert`（从未实现）与 `catalog/explain/invariants/examples`（是 help 的能力，不是 op），
 * 这些调用会被门面放行、再落到不存在实现 → internal，属于「声明了但不可用」。
 */
export const FACADE_GROUPS: Record<string, string[]> = {
  calc: ['evaluate', 'solve', 'derivative', 'integral', 'simplify', 'expand', 'roots', 'matrix', 'eigen', 'system', 'stats', 'dist', 'regression', 'ode', 'recurrence', 'balance', 'compare', 'interval', 'ledger', 'consistency', 'formula', 'formulas'],
  derive: ['world', 'derivation', 'bodies', 'feasibility', 'quick_feasible', 'hierarchy', 'world_state', 'chain', 'threshold', 'scaling', 'anchor', 'extract_numbers', 'units_audit', 'timeline_check', 'impact'],
  manage: ['workspace', 'help'],
}

/**
 * 分发入口（新实现）。
 *
 * 先处理门面（calc/derive/manage），其余按 operation 走 switch。
 *
 * @param operation - 操作名（含门面名）
 * @param rawArgs - 原始参数
 * @returns 结果；不认识返回 null（由调用方回落）
 */
/**
 * 把地图结果导出为文件（默认 $DSH_MATH_CALC_HOME/exports/）。
 *
 * @param result - 地图结果（ascii/notes/era）
 * @param format - txt / md / json
 * @param hint - 文件名提示（seed 或时期）
 * @returns 绝对路径
 */
function exportMapFile(result: Record<string, unknown>, format: string, hint: string): string {
  const base = process.env["DSH_MATH_CALC_HOME"] ?? "."
  const dir = join(base, "exports")
  mkdirSync(dir, { recursive: true })
  const stamp = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19)
  const file = join(dir, "map-" + hint.replace(/[^A-Za-z0-9_-]/g, "_") + "-" + stamp + "." + format)
  const content =
    format === "json"
      ? JSON.stringify(result, null, 1)
      : ["# 世界地图（" + hint + "）", "", String.fromCharCode(96,96,96), String(result["ascii"] ?? ""), String.fromCharCode(96,96,96), "", ...((result["notes"] as string[] | undefined) ?? [])].join("\n")
  writeFileSync(file, content, "utf8")
  return file
}
/**
 * 新实现分发入口（69 个 operation）。
 *
 * @param operation - operation 名（已归一）
/**
 * 内核能力清单缓存。**唯一事实源是内核脚本**（方案 §7.3）。
 *
 * 硬编码清单会与内核漂移：实测「宿主加载旧插件 + 磁盘上的新内核」时，
 * 内核有 55 个能力而插件白名单只有 20 个，新能力全被误判成「未知内核能力」。
 * 首次调用时向内核要清单并缓存；插件重载后随进程重建。
 */
let kernelCapabilityCache: string[] | null = null

/** 首次握手发现的契约不兼容提示，随下一次内核结果以 notice 给出一次。 */
let kernelContractNote: string | null = null

/**
 * 内核不可用时的**兜底清单**：只用于区分「能力名拼错」与「环境没装」，
 * 不承担事实源职责（r112 守护这条语义：没装 Python 时传拼错的名字必须报 unknown_subcommand，
 * 而不是一律 unavailable，否则排查方向会错）。
 */
const FALLBACK_CAPABILITIES = new Set([
  'integrate', 'differentiate', 'simplify', 'solve', 'dsolve', 'series', 'limit', 'linalg',
  'stats', 'optimize', 'root_find', 'number_theory', 'fft', 'ode_num',
  'special', 'combinatorics', 'markov', 'fractal', 'nonparam', 'sysid',
  'tensor', 'omp', 'integral_eq', 'fuzzy', 'control', 'order',
  'survival', 'kriging', 'kalman', 'sensitivity', 'doe', 'mcmc',
  'logic', 'lqr', 'causal', 'ml', 'fem', 'actuarial',
  'crypto', 'finance', 'game', 'dynamics', 'info', 'signalproc',
  'lie', 'diffgeom', 'complex', 'econometrics', 'proof',
  'groebner', 'category', 'homology', 'operator', 'proofcheck', 'grouprep',
  'numberfield',
  'graph_alg', 'qp', 'sobol', 'wavelet', 'cox', 'fem2d', 'algebra', 'specfun', 'numethods', 'timeseries', 'transform', 'geometry', 'optimal_control', 'queue',
  'decomp', 'prover', 'misc', 'plot',
])

/**
 * 校验能力名：首次向内核要清单（约 5 ms）并缓存，此后以内核为准。
 * 内核不可用时退回 FALLBACK_CAPABILITIES —— 仍能区分拼错，然后交给 kernelCall 报 unavailable。
 */
async function assertKernelCapability(capability: string): Promise<void> {
  if (kernelCapabilityCache === null) {
    try {
      const info = await kernelCapabilities()
      const contract = (info as { contract?: string }).contract
      kernelCapabilityCache = Object.keys((info as { capabilities?: Record<string, unknown> }).capabilities ?? {})
      if (!contractCompatible(contract)) {
        kernelContractNote =
          '内核契约 ' + String(contract ?? '未知') + ' 与插件期望的 ' + KERNEL_CONTRACT +
          ' 主版本不同：结果字段可能对不上，建议重装插件，或用 npm run kernel:setup 检查内核环境。'
      }
    } catch {
      if (!FALLBACK_CAPABILITIES.has(capability)) {
        throw new CalcError('unknown_subcommand', '未知内核能力：' + capability, '可用：' + [...FALLBACK_CAPABILITIES].join('、'))
      }
      return
    }
  }
  if (!kernelCapabilityCache.includes(capability)) {
    throw new CalcError('unknown_subcommand', '未知内核能力：' + capability, '可用：' + kernelCapabilityCache.join('、'))
  }
}

/**
 * 执行 pipeline 编排：按 DAG 顺序逐步调用，前序输出经 {{步骤.字段}} 引用注入。
 *
 * 依赖由 needs 或参数引用推断；本层只做拓扑排序、引用替换与结果传递，
 * 不做任何领域决策，也不改写步骤自身的结果。
 *
 * @param args - 含 steps 的参数袋
 * @returns 各步结果与执行轨迹
 * @throws CalcError 步骤声明非法（空、重名、缺依赖、有环）或步骤 op 不认识时
 */
/**
 * 百分数口径公式（输出「12 表示 12%」）。
 *
 * 与 formulas.json 里 unit 写 % 的条目对应。只用于 pipeline 跨步判断
 * 「上游给 12、下游当 0.12 收」这种差 100 倍的接法 —— **不做自动换算**，
 * 那等于替调用方猜口径（R12）。发现不一致就点名，让人自己补 ÷100。
 * 这些条目多来自工程应用层配方（货币与通胀、阶级分配、贸易与运输等），是配方交付
 * 时引入的口径闸；新增百分数公式须同步登记到此 Set。
 */
const PERCENT_OUTPUT_FORMULAS = new Set([
  'mass_percent',
  'inflation_from_money_growth',
  'old_age_dependency_ratio',
  'urbanization_rate',
  'daylight_factor',
  'water_recovery_closure',
  'okun_law',
  'inflation_rate_from_index',
  'seigniorage_max_inflation',
])

/** 参数 desc 里出现这些词，就认为该参数要 0.12 而不是 12。 */
const DECIMAL_PARAM_HINTS = ['小数', '十进制']

/**
 * 收集一段 args 里所有 {{步骤名.字段}} 引用，并记下它落在哪个参数名下。
 *
 * @param value - 待扫描的值（可嵌套对象/数组）
 * @param path - 当前路径；最后一段被当作参数名
 * @param out - 输出集合
 */
function collectStepRefs(value: unknown, path: string[], out: Array<{ step: string; param: string }>): void {
  if (typeof value === 'string') {
    const pattern = /\{\{\s*([A-Za-z0-9_-]+)\./g
    let match = pattern.exec(value)
    while (match !== null) {
      out.push({ step: match[1] ?? '', param: path[path.length - 1] ?? '' })
      match = pattern.exec(value)
    }
    return
  }
  if (Array.isArray(value)) {
    for (let index = 0; index < value.length; index += 1) collectStepRefs(value[index], [...path, String(index)], out)
    return
  }
  const record = asRecord(value)
  if (record !== undefined) for (const [key, item] of Object.entries(record)) collectStepRefs(item, [...path, key], out)
}

async function runPipelineSpec(args: Record<string, unknown>): Promise<DispatchOutcome> {
  const rawSteps = args['workflow']
  if (!Array.isArray(rawSteps) || rawSteps.length === 0) {
    throw new CalcError(
      'missing_params',
      'pipeline 需要 workflow 数组',
      '例如 {operation:"pipeline", workflow:[{as:"s1", op:"evaluate", args:{expression:"2+3"}},{as:"s2", op:"evaluate", args:{expression:"{{s1.value}}*10"}}]}。',
    )
  }
  const steps: PipelineStep[] = []
  for (const item of rawSteps) {
    const record = asRecord(item)
    if (record === undefined) {
      throw new CalcError('invalid_argument', 'workflow 里每一项必须是对象', '每步形如 {as:"s1", op:"evaluate", args:{...}}。')
    }
    const alias = typeof record['as'] === 'string' ? record['as'] : ''
    const op = typeof record['op'] === 'string' ? record['op'] : ''
    if (alias === '' || op === '') {
      throw new CalcError('invalid_argument', 'workflow 每项都需要 as 与 op', 'as 是步骤名（供后续引用），op 是要调用的 operation。')
    }
    const needsRaw = record['needs']
    const needs = Array.isArray(needsRaw) ? needsRaw.filter((entry): entry is string => typeof entry === 'string') : undefined
    steps.push({
      as: alias,
      op,
      args: asRecord(record['args']) ?? {},
      ...(needs === undefined ? {} : { needs }),
    })
  }
  let plan
  try {
    plan = planPipeline(steps)
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    throw new CalcError('invalid_argument', '编排声明有误：' + message, '需要：步骤名唯一、依赖存在、无环。')
  }
  const outputs = new Map<string, unknown>()
  const records: Array<{ step: string; op: string; result: string; value: unknown }> = []
  /** 公式 id → 只吃小数的参数名（desc 里写了「小数」的那些）。 */
  const decimalParams = new Map<string, Set<string>>()
  for (const entry of dataOf<Array<Record<string, unknown>>>('formulas', 'formulas.json', [])) {
    const params = asRecord(entry['params'])
    if (params === undefined) continue
    const names = new Set<string>()
    for (const [paramName, spec] of Object.entries(params)) {
      const desc = String((asRecord(spec) ?? {})['desc'] ?? '')
      if (DECIMAL_PARAM_HINTS.some((hint) => desc.includes(hint))) names.add(paramName)
    }
    if (names.size > 0) decimalParams.set(String(entry['id']), names)
  }
  /** 步骤名 → 它输出百分数的公式 id。 */
  const upstreamPercent = new Map<string, string>()
  const scaleWarnings: string[] = []
  for (const name of plan.order) {
    const step = steps.find((item) => item.as === name)
    if (step === undefined) continue
    /** 跨步标度检查（见 PERCENT_OUTPUT_FORMULAS 注释）：只点名，不自动换算。 */
    const stepRefs: Array<{ step: string; param: string }> = []
    collectStepRefs(step.args ?? {}, [], stepRefs)
    const currentFormulaId = typeof (step.args ?? {})['formula'] === 'string' ? String((step.args ?? {})['formula']) : ''
    for (const ref of stepRefs) {
      const upstreamId = upstreamPercent.get(ref.step)
      if (upstreamId === undefined) continue
      if (decimalParams.get(currentFormulaId)?.has(ref.param) !== true) continue
      scaleWarnings.push(
        '⚠ 口径不一致：' + ref.step + '（' + upstreamId + '）输出的是百分数（12 表示 12%），而 ' + name +
        ' 的参数 ' + ref.param + ' 要的是小数（0.12）——直接接会差 100 倍，请先除 100，或改用小数口径的公式。',
      )
    }
    const callArgs = resolveRefs(step.args ?? {}, outputs) as Record<string, unknown>
    // op 可以是 operation 名，也可以直接写内核能力名（integrate/survival/…）：
    // 前者在 dispatchNew 里命中，后者回退到 kernel 分支。名字是否真能用交给内核判别，
    // 这样没装 Python 时报的是 unavailable 而不是「不认识」。
    /**
     * 步骤失败就停：包一层把「第几步、哪个 op、前面哪些已成功」写进消息，
     * 否则 AI 只看到某个内层 op 的原始报错，不知道编排整体走到哪。
     */
    let outcome
    try {
      outcome = await Promise.resolve(dispatchNew(step.op, callArgs))
      if ((outcome === null || outcome === undefined) && FALLBACK_CAPABILITIES.has(step.op)) {
        outcome = await Promise.resolve(dispatchNew('kernel', { ...callArgs, capability: step.op }))
      }
    } catch (error) {
      const original = error instanceof Error ? error.message : String(error)
      const failureType = error instanceof CalcError ? error.type : 'internal'
      const doneSteps = records.length === 0 ? '无' : records.map((item) => item.step).join(' → ')
      const failureHint = [
        error instanceof CalcError && typeof error.hint === 'string' ? error.hint : '',
        '已完成：' + doneSteps + '；后续步骤没有执行。修好这一步后可整条重跑（步骤无副作用，重复执行安全）。',
      ].filter((line) => line !== '').join(' ｜ ')
      throw new CalcError(
        failureType,
        '编排第 ' + (records.length + 1) + ' 步 ' + name + '（' + step.op + '）失败：' + original,
        failureHint,
      )
    }
    if (outcome === null || outcome === undefined) {
      throw new CalcError(
        'unknown_subcommand',
        '步骤 ' + name + ' 的 op 不认识：' + step.op,
        '可用 operation 见 help，也可以直接写内核能力名（如 integrate、survival）。',
      )
    }
    outputs.set(name, { value: outcome.value, result: outcome.result })
    records.push({ step: name, op: step.op, result: outcome.result, value: outcome.value })
    if (step.op === 'formula' && typeof callArgs['formula'] === 'string' && PERCENT_OUTPUT_FORMULAS.has(callArgs['formula'])) upstreamPercent.set(name, callArgs['formula'])
  }
  const lines = ['═══ 编排（' + records.length + ' 步）═══', '', '  顺序：' + plan.order.join(' → ')]
  if (scaleWarnings.length > 0) {
    lines.push('')
    for (const warning of scaleWarnings) lines.push('  ' + warning)
  }
  for (const record of records) {
    const head = record.result.split('\n').map((line) => line.trim()).filter((line) => line !== '')[0] ?? ''
    lines.push('  ' + record.step + '（' + record.op + '）→ ' + head.slice(0, 100))
  }
  const last = records[records.length - 1]
  lines.push('', '  末步 ' + last.step + ' 结果：', last.result.split('\n').map((line) => '    ' + line).join('\n'))
  return {
    result: lines.join('\n'),
    value: { steps: records, order: plan.order, edges: plan.edges, trace: plan.trace, last: last.value, warnings: scaleWarnings },
  }
}

/**
 * 从工作区取「上次 world 记住的参数」。
 *
 * 显式传 world 时一律以调用方为准、不读工作区——避免「我明明传了却被覆盖」。
 *
 * @param args - 调用参数
 * @returns world 为 null 表示没有可继承的
 */
function inheritWorkspaceWorld(args: Record<string, unknown>): Record<string, unknown> | null {
  if (args['world'] !== undefined && args['world'] !== null) return null
  const saved = loadWorkspaceFile(currentWorkspace()).world
  if (saved === null || typeof saved !== 'object' || Array.isArray(saved)) return null
  return Object.keys(saved).length > 0 ? saved : null
}

/**
 * 把 world 的显式输入记进当前工作区。
 *
 * 落盘失败也返回一段提示而不是静默——否则作者会以为接力生效了。
 *
 * @param inputs - profile.inputs
 * @returns 给作者的提示；没有任何显式参数时返回空串
 */
function rememberWorldInputs(inputs: unknown): string {
  if (inputs === null || typeof inputs !== 'object' || Array.isArray(inputs)) return ''
  const keys = Object.keys(inputs)
  try {
    const data = loadWorkspaceFile(currentWorkspace())
    /** 本次跑的是地球默认、但工作区还记着旧参数：必须说出来，否则下一步用的是旧世界。 */
    if (keys.length === 0) {
      const kept = Object.keys(data.world)
      if (kept.length === 0) return ''
      return '本次没改任何星球参数（= 地球默认），但工作区「' + currentWorkspace() + '」还记着上次的 ' + kept.join('、') + '；接着跑 derivation 仍会沿用那份。要用地球参数推演，显式传 world:{}。'
    }
    data.world = inputs as Record<string, unknown>
    saveWorkspaceFile(data)
    return '世界参数已记进工作区「' + currentWorkspace() + '」（' + keys.join('、') + '）：接着跑 derivation 会自动沿用；要换世界显式传 world:{...}。'
  } catch (error) {
    return '世界参数没能记进工作区（' + (error instanceof Error ? error.message : String(error)) + '）；后续 derivation 请显式传 world:{...}。'
  }
}

/**
 * 给「吃世界参数」的 op 补上工作区记忆。
 *
 * @param args - 调用参数
 * @returns 补过 world 的参数 + 提示语（没有可继承的时 note 为空串）
 */
function withInheritedWorld(args: Record<string, unknown>): { args: Record<string, unknown>; note: string } {
  const inherited = inheritWorkspaceWorld(args)
  if (inherited === null) return { args, note: '' }
  return {
    args: { ...args, world: inherited },
    note: '沿用工作区「' + currentWorkspace() + '」记住的世界参数（' + Object.keys(inherited).join('、') + '）；要换世界显式传 world:{...}。',
  }
}

/**
 * 把提示语并进结果的 notice（不碰 result）。
 *
 * @param outcome - 原结果
 * @param note - 要追加的提示；空串表示不加
 * @returns 新结果
 */
export function kernelScaleNotice(capability: string, args: Record<string, unknown>): string {
  const tip = (n: number, what: string): string =>
    '⚠ 规模提示：' + capability + ' 的' + what + '为 ' + n + '，较大——单次计算可能耗时数秒到数十秒，超过约 30 秒会触发客户端超时；如非必要可降采样或分块。'
  if (capability === 'linalg' && Array.isArray(args['matrix'])) {
    const rows = args['matrix'] as unknown[]
    const first = rows[0]
    const cols = Array.isArray(first) ? first.length : 0
    const n = Math.max(rows.length, cols)
    if (n > 500) return tip(n, '矩阵阶数')
  }
  if (capability === 'fft' && Array.isArray(args['data'])) {
    const n = (args['data'] as unknown[]).length
    if (n > 1048576) return tip(n, '序列长度（>2^20）')
  }
  if (capability === 'kriging' && Array.isArray(args['samplePoints'])) {
    const n = (args['samplePoints'] as unknown[]).length
    if (n > 2000) return tip(n, '样本点数')
  }
  if (capability === 'mcmc') {
    const particles = Number(args['particles'] ?? 0)
    const draws = Number(args['draws'] ?? 0)
    const chains = Array.isArray(args['chains']) ? (args['chains'] as unknown[]).length : 0
    const n = Math.max(particles, draws, chains)
    if (n > 1000000) return tip(n, '采样规模')
  }
  return ''
}

/**
 * 内核输入规模提示：只提醒不阻断（超时兜底仍是客户端 30 s）。
 *
 * 大矩阵 / 长序列 / 大样本会显著拖慢单次计算，提前告知调用方可降采样或分块；
 * 只有确实超过阈值才返回文本，正常规模返回空串（不打扰）。
 *
 * @param capability - 内核能力名
 * @param args - 已按白名单透传给内核的参数
 * @returns 提示文本；规模正常时为空串
 */
function withNotice<T extends { result: string; value: unknown; notice?: string }>(outcome: T, note: string): T {
  if (note === '') return outcome
  return { ...outcome, notice: [outcome.notice, note].filter((line): line is string => typeof line === 'string' && line !== '').join('\n') }
}

/**
 * 按 operation 分派到具体实现。
 *
 * kernel 分支返回 Promise（内核是常驻子进程），tool 层已 await，能正确等待；
 * 其余分支同步返回，不属于新实现时返回 null 交给老入口。
 *
 * @param operation - 操作名
 * @param rawArgs - 原始参数袋
 * @returns 处理结果；不属于新实现时 null（交给老入口）
 */

export function dispatchNew(operation: string, rawArgs: Record<string, unknown>): DispatchOutcome | null {
  const args = normalizeArgs(rawArgs)
  /**
   * 合并别名（2026-11-16）：功能重复的入口收进主 op，旧名仍可用。
   * - quick_feasible → feasibility(quick:true)
   * - world-build    → world(profile:"full")
   * - formula-table  → formulas(query:"table")
   */
  if (operation === 'quick_feasible') return dispatchNew('feasibility', { ...args, quick: true })
  if (operation === 'world-build') return dispatchNew('world', { ...args, profile: 'full' })
  /**
   * 门面转发：`{operation:"calc", op:"solve"}` → 内部按 solve 走。
   *
   * 用户要求（2026-11-16）：子命令太多要不要合并。做法：**加门面、不删旧名**——
   * 旧调用全部继续可用，新调用可以只记 3 个入口。
   */
  const group = FACADE_GROUPS[operation]
  if (group !== undefined) {
    const inner = str(args, 'op') ?? ''
    if (inner === '') {
      /** 门面免 op：按参数推断默认子命令（calc→evaluate/solve；derive→derivation/world）。 */
      let inferred = ''
      if (operation === 'calc') {
        if (Array.isArray(args['expressions'])) inferred = 'evaluate'
        else if (typeof args['expression'] === 'string') inferred = args['expression'].includes('=') ? 'solve' : 'evaluate'
        else if (Array.isArray(args['equations']) || typeof args['equation'] === 'string') inferred = 'solve'
      } else if (operation === 'derive') {
        if (typeof args['derivation'] === 'string') inferred = 'derivation'
        else if (args['world'] !== undefined || args['planetMass'] !== undefined || args['starMass'] !== undefined || args['orbitAU'] !== undefined) inferred = 'world'
      }
      if (inferred !== '') {
        const rest = { ...args }
        delete rest['op']
        /** 门面有时收到 equations 数组；solve 只认 expression 逗号串，这里合流。 */
        if (inferred === 'solve' && typeof rest['expression'] !== 'string') {
          const list = Array.isArray(rest['equations'])
            ? (rest['equations'] as unknown[]).map(String)
            : typeof rest['equation'] === 'string' ? [rest['equation'] as string] : []
          if (list.length > 0) rest['expression'] = list.join(', ')
        }
        return dispatchNew(inferred, rest)
      }
      return { result: '门面「' + operation + '」需要 op（子命令）。可用：' + group.join(' / '), value: { facade: operation, operations: group } } as never
    }
    if (!group.includes(inner)) {
      return { result: '门面「' + operation + '」不接受 op「' + inner + '」。可用：' + group.join(' / '), value: { facade: operation, operations: group } } as never
    }
    const rest = { ...args }
    delete rest['op']
    return dispatchNew(inner, rest)
  }
  /**
   * 区间端点类型门禁（2026-12-15）：from / to 只认有限数字。
   *
   * 旧行为：`typeof args['from'] === 'number' ? ... : undefined` —— 传字符串 "0" 被当成没给，
   * integral 会静默退回不定积分（还带 + C）、ode 静默用默认 0..1，ok=true 看不出参数没生效。
   * 现在明确报 invalid_argument；impact 的 from 是节点名（字符串合法），不在此列。
   */
  if (operation === 'derivative' || operation === 'integral' || operation === 'simplify' || operation === 'expand' || operation === 'ode') {
    for (const key of ['from', 'to']) {
      const value = args[key]
      if (value !== undefined && (typeof value !== 'number' || !Number.isFinite(value))) {
        const shown = typeof value === 'string' ? '"' + value + '"' : String(value)
        throw new CalcError(
          'invalid_argument',
          operation + ' 的 ' + key + ' 必须是数字（收到 ' + shown + '，类型 ' + (value === null ? 'null' : typeof value) + '）',
          'from / to 是数值区间端点，请直接传数字（如 from: 0, to: 3），不要加引号；π 等常量请传数值（如 to: 3.141592653589793）。',
        )
      }
    }
  }
  /**
   * ## ★ worldDeps 必须惰性（2026-12-13 性能）
   *
   * 这两个值只有 `world` 一个分支用，但原先放在 switch **之前**，
   * 于是**每个** operation（含 evaluate）都要付一次：
   * `constantsTable()` 每次重建整张常量表（316 项 `Object.fromEntries`），
   * cpu-prof 实测占 dispatchNew 自耗时的 4.52%。
   *
   * 改成按需取用（`worldDeps()` 内部仍有模块级缓存，不重复读盘）。
   */
  let worldDepsCache: { constants: Record<string, number>; starClasses: never } | null = null
  const worldDeps = (): { constants: Record<string, number>; starClasses: never } => {
    if (worldDepsCache === null) {
      worldDepsCache = {
        constants: constantsTable(),
        starClasses: dataOf<Array<Record<string, unknown>>>('stars', 'stars.json', []) as never,
      }
    }
    return worldDepsCache
  }

  switch (operation) {
    case 'world': {
      /** 合并：profile:"full" 追加完整世界编排（原 world-build）。 */
      if (args['profile'] === 'full') {
        const built = buildWorldProfile({ planetMass: num(args, 'planetMass'), planetRadius: num(args, 'planetRadius'), orbitAU: num(args, 'orbitAU'), starMass: num(args, 'starMass'), rotationHours: num(args, 'rotationHours'), obliquityDeg: num(args, 'obliquityDeg'), initialPopulation: num(args, 'initialPopulation'), muPerPerson: num(args, 'muPerPerson'), useMap: bool(args, 'useMap') === true, mapSeed: num(args, 'mapSeed') })
        const base = dispatchNew('world', { ...args, profile: undefined }) as { result?: string; value?: unknown } | null
        const lines = [String(base?.result ?? ''), '', '═══ 完整世界画像（profile:full）═══', '']
        for (const note of built.notes) lines.push('  ' + note)
        lines.push('', '  ★ 瓶颈：' + built.bottleneck)
        return { result: lines.join('\n'), value: { ...(base?.value as Record<string, unknown>), build: built } } as never
      }
      /**
       * terrain.kind 拼错必须报错（T3-13）。
       *
       * 旧行为：world 不读 terrain.kind，拼错的 'coastel' 被静默丢弃，
       * 输出一份「正常」的气候——作者以为地形生效了。
       * 局地气候本身由 topology/terrain 计算，world 只做行星级。
       */
      const terrainInput = rec(args, 'terrain')
      const kind = terrainInput?.['kind']
      if (kind !== undefined) {
        const KINDS = ['coastal', 'plain', 'plateau', 'mountain', 'valley', 'desert', 'forest', 'tundra', 'island', 'lake', 'ocean', 'sea', 'ice', 'volcano', 'gas', 'urban', 'hive', 'cave', 'sky', 'space']
        if (typeof kind !== 'string' || !KINDS.includes(kind)) {
          throw new CalcError(
            'invalid_argument',
            '不认识的 terrain.kind「' + String(kind) + '」',
            '可用：' + KINDS.join(' / ') + '。注意 world 本身只做行星级气候；局地地形气候由 topology/terrain 计算。',
          )
        }
      }
      const outcome = runWorld(args as WorldOpInput, worldDeps())
      /** 把这次的世界参数记进工作区，供 derivation 等下游默认沿用。 */
      const remembered = rememberWorldInputs((outcome.value as { inputs?: unknown } | null)?.inputs)
      /**
       * 地球标定提示（W09-T4-11）。
       *
       * 全部用默认值时，输出就是地球的推算结果；不标出来的话，
       * 作者会把「地球值」当成自己世界的结论。
       */
      const WORLD_KEYS = ['planetMass', 'planetRadius', 'rotationHours', 'obliquityDeg', 'starMass', 'starRadius', 'starTemp', 'orbitAU', 'eccentricity', 'albedo', 'pressure', 'molarMass', 'world']
      const customized = WORLD_KEYS.some((key) => args[key] !== undefined)
      const earthNotice = customized ? undefined : '地球标定：本次未改任何星球参数，结果即地球默认值；要推演别的世界请改 planetMass / starTemp 等。'
      const merged = [outcome.notice, earthNotice, remembered].filter((item): item is string => typeof item === 'string' && item !== '')
      /**
       * 局地地形气候（2026-11-17 接入）。
       *
       * 以前 world 只校验 terrain.kind 是否拼错，**算完就丢**——
       * describeTerrain 写好了却没人调用，是死代码。
       * 现在给了 terrain 就附一节局地气候，让 ocean/volcano/gas 真的产生后果。
       */
      let localSection = ''
      let localValue: unknown
      if (terrainInput !== undefined && typeof terrainInput['kind'] === 'string') {
        try {
          const local = describeTerrain({
            kind: terrainInput['kind'] as never,
            ...(typeof terrainInput['elevation'] === 'number' ? { elevation: terrainInput['elevation'] as number } : {}),
            ...(typeof terrainInput['distanceToSea'] === 'number' ? { distanceToSea: terrainInput['distanceToSea'] as number } : {}),
            ...(typeof terrainInput['latitudeDeg'] === 'number' ? { latitudeDeg: terrainInput['latitudeDeg'] as number } : {}),
            ...(typeof terrainInput['windward'] === 'number' ? { windward: terrainInput['windward'] as number } : {}),
            ...(typeof terrainInput['reliefHeight'] === 'number' ? { reliefHeight: terrainInput['reliefHeight'] as number } : {}),
            ...(typeof terrainInput['humidity'] === 'number' ? { humidity: terrainInput['humidity'] as number } : {}),
            ...(typeof terrainInput['annualPrecipMm'] === 'number' ? { annualPrecipMm: terrainInput['annualPrecipMm'] as number } : {}),
          })
          const kindOfTerrain = String(terrainInput['kind'])
          /** 真空/气态巨行星没有「年均温/生长季」这些量，别印出来自相矛盾的数字。 */
          const noSurface = kindOfTerrain === 'space' || kindOfTerrain === 'gas'
          const localLines = ['', '═══ 局地地形气候（' + kindOfTerrain + '）═══']
          if (noSurface) {
            localLines.push('  ' + local.terrain.habitability)
            localLines.push('  ' + local.terrain.precipPattern)
          } else {
            localLines.push('  年均温 ' + local.terrain.meanTempC.toFixed(1) + '°C（偏离基准 ' + (local.terrain.tempAnomaly >= 0 ? '+' : '') + local.terrain.tempAnomaly.toFixed(1) + ' K）')
            localLines.push('  年降水 ' + local.terrain.annualPrecipMm.toFixed(0) + ' mm，' + local.terrain.precipPattern)
            localLines.push('  生长季 ' + local.terrain.growingSeasonDays.toFixed(0) + ' 天，无霜期 ' + local.terrain.frostFreeDays.toFixed(0) + ' 天')
          }
          for (const item of (local.phenomena ?? []).slice(0, 4)) localLines.push('  · ' + item)
          for (const item of (local.visibleEffects ?? []).slice(0, 3)) localLines.push('  ▸ ' + item)
          localSection = localLines.join('\n')
          localValue = local
        } catch {
          /** 局地气候算不出不影响主结果（kind 已校验合法）。 */
        }
      }
      return {
        result: outcome.result + localSection,
        value: localValue !== undefined ? { ...(outcome.value as Record<string, unknown>), localClimate: localValue } : outcome.value,
        ...(merged.length > 0 ? { notice: merged.join('\n') } : {}),
      }
    }

    case 'derivation': {
      /**
       * 世界参数接力：没显式传 world 时沿用工作区记住的那份。
       *
       * 以前这里直接用默认地球——先跑 world{planetMass:1.4} 再跑 derivation，
       * 拿到的是地球量级的结果且毫无提示。现在继承 + 声明来源，显式传参优先。
       */
      const inherit = withInheritedWorld(args)
      return withNotice(runDerivation(inherit.args, worldDeps()), inherit.note)
    }

    case 'topology': {
      /** world 没显式给时沿用工作区记住的那份（承重/连接性等约束要用到它）。 */
      const inherit = withInheritedWorld(args)
      const topologyBase = rec(inherit.args, 'topology')
      if (topologyBase === undefined) return withNotice(runTopology(inherit.args as never), inherit.note)
      /** 顶层别名并进 topology 对象（schema 声明了 area/massKg/fromPoint 等别名）。 */
      const mergedTopology = { ...topologyBase }
      for (const key of ['kind', 'levels', 'area', 'massKg', 'speedKph', 'energyJ', 'energyPerKmJ', 'fromPoint', 'toPoint', 'obstacles', 'gridKm', 'safetyKm']) {
        if (mergedTopology[key] === undefined && inherit.args[key] !== undefined) mergedTopology[key] = inherit.args[key]
      }
      if (mergedTopology['world'] === undefined && inherit.args['world'] !== undefined) mergedTopology['world'] = inherit.args['world']
      /** 顶层 kind 补进 building/vehicle 对象：schema 说 kind 是 structure 的顶层别名，
       *  两种写法（扁平 / 嵌套漏 kind）都应能用，避免「不认识的 kind undefined」。 */
      for (const slot of ['building', 'vehicle']) {
        const node = mergedTopology[slot] as Record<string, unknown> | undefined
        if (node !== undefined && node !== null && typeof node === 'object' && node['kind'] === undefined && typeof mergedTopology['kind'] === 'string') node['kind'] = mergedTopology['kind']
      }
      return withNotice(runTopology(mergedTopology as never), inherit.note)
    }

    case 'world-map': {
      /**
       * P2 参数契约：world-map 的参数直接决定网格大小与耗时，拼错的键
       * （如 mapWidht）或嵌套结构（如 worldMap）会被静默忽略、ok=true
       * 但实际按默认值算，调用方以为生效。这里对白名单外的键明确拒绝，
       * 而不是只在 notice 里提示。
       */
      const WORLD_MAP_PARAM_KEYS: ReadonlySet<string> = new Set([
        'worldTopology', 'planetRadiusKm', 'mapDistance', 'climate',
        'mapSeed', 'seed', 'mapWidth', 'mapHeight', 'seaLevel', 'mountainScale',
        'riverCount', 'nationCount', 'mineralDensity', 'edits',
        'globalMeanK', 'greenhouseK', 'ascii', 'asciiWidth', 'asciiHeight',
        'focusRegions', 'vertical', 'verticalLayers', 'focusQuery', 'verticalPoint',
        'maxElevationM', 'earthNode', 'format', 'layers', 'colorOverrides',
        'countryOverrides', 'earthEra', 'mapModel', 'modelName', 'export',
        'svgWidth', 'viewBox', 'graticule', 'svgLabels', 'svgMinerals',
        'starMass', 'orbitAU', 'albedo',
      ])
      /** 工具级全局键（不属 world-map 参数，但任何 operation 都可能带）。 */
      const WORLD_MAP_GLOBAL_KEYS: ReadonlySet<string> = new Set(['operation', 'as', 'calls', 'precision', 'displayPrecision', 'saveAs', 'label', 'terse', 'expression'])
      const worldMapUnknown = Object.keys(args).filter((key) =>
        !WORLD_MAP_PARAM_KEYS.has(key) &&
        !WORLD_MAP_GLOBAL_KEYS.has(key) &&
        args[key] !== undefined
      )
      if (worldMapUnknown.length > 0) {
        throw new CalcError('unknown_argument', 'world-map 不认识这些参数：' + worldMapUnknown.join(', '), 'world-map 的参数名拼错或嵌套了别的结构，会被静默忽略并按默认值算。可用参数见工具 schema。')
      }
      /** 真实地球历史节点：默认输出**文本地图**（给 AI 读），需要矢量图才给 svg。 */
      if (typeof args['earthNode'] === 'string' && (args['earthNode'] as string).trim() !== '') {
        const borders = dataOf<BorderCountry[]>('earth-borders', 'earth-borders.json', [])
        const nodes = dataOf<Record<string, HistoryNode>>('earth-nodes', 'earth-nodes.json', {})
        const node = pickNode(nodes, args['earthNode'] as string)
        const nodeView = Array.isArray(args['viewBox']) && (args['viewBox'] as unknown[]).length === 4
          ? (args['viewBox'] as number[]).map(Number) as [number, number, number, number]
          : undefined
        /** 只有显式要 svg 时才生成矢量（体积大）。 */
        if (args['format'] === 'svg') {
          const svg = renderEarthNodeSvg(borders, args['earthNode'] as string, {
            width: num(args, 'svgWidth'),
            viewBox: nodeView,
            graticule: bool(args, 'graticule') !== false,
            labels: bool(args, 'svgLabels') !== false,
          })
          const file = exportMapFile({ svg, ascii: svg }, 'svg', 'node-' + String(args['earthNode']))
          return { result: '矢量地图已导出：' + file + '（' + svg.length + ' 字节）', value: { svg, exportPath: file, node: String(args['earthNode']) } } as never
        }
        /** 多层：powers / water / terrain / all（默认 all）。 */
        const layerList = strList(args, 'layers')
        const water = dataOf<WaterData>('earth-water', 'earth-water.json', { rivers: [], lakes: [] })
        const terrain = dataOf<TerrainRegion[]>('earth-terrain', 'earth-terrain.json', [])
        const elevation = dataOf<ElevationData>('earth-elevation', 'earth-elevation.json', { peaks: [], regions: [] })
        const layered = renderLayers(borders as unknown as LayerCountry[], pickLayerNode(nodes, String(args['earthNode'])), water, terrain, {
          width: num(args, 'asciiWidth'),
          height: num(args, 'asciiHeight'),
          viewBox: nodeView,
          ...(layerList !== undefined ? { layers: layerList } : {}),
        }, elevation)
        return { result: layered.text, value: { node: String(args['earthNode']), name: node.name, sub: node.sub, layers: layerList ?? ['all'], cells: layered.cells, powers: node.powers.map((power) => ({ name: power.name, color: power.color })) } } as never
      }

            /** 地图模型：save / load / list（存数据层，kind map-model）。 */
      const modelAction = typeof args['mapModel'] === 'string' ? (args['mapModel'] as string).trim() : ''
      const modelName = typeof args['modelName'] === 'string' ? (args['modelName'] as string).trim() : ''
      if (modelAction === 'save') {
        if (modelName === '') throw new CalcError('missing_params', 'mapModel 为 save 时需要 modelName', '例：{operation:"world-map", mapModel:"save", modelName:"北境地图", mapSeed:7}。')
        const snapshot: Record<string, unknown> = {}
        for (const key of ['mapSeed', 'mapWidth', 'mapHeight', 'seaLevel', 'mountainScale', 'riverCount', 'nationCount', 'mineralDensity', 'worldTopology', 'planetRadiusKm', 'earthEra', 'asciiWidth', 'asciiHeight', 'edits', 'climate', 'vertical', 'verticalLayers', 'verticalPoint']) {
          if (args[key] !== undefined) snapshot[key] = args[key]
        }
        const record = putRecord({ kind: 'map-model', name: modelName, payload: snapshot })
        return { result: '已保存地图模型「' + modelName + '」（' + record.id + '）。用 mapModel:"load" + modelName 重建。', value: { model: record } } as never
      }
      if (modelAction === 'load') {
        if (modelName === '') throw new CalcError('missing_params', 'mapModel 为 load 时需要 modelName', '')
        const record = getRecord(recordId('map-model', modelName))
        if (record === null) throw new CalcError('unknown_symbol', '没有地图模型「' + modelName + '」', '用 mapModel:"list" 看已保存的。')
        const restored = (record.payload ?? {}) as Record<string, unknown>
        const rebuilt = dispatchNew('world-map', { ...restored })
        return { result: '已加载地图模型「' + modelName + '」\n' + String(rebuilt?.result ?? ''), value: { ...((rebuilt?.value as Record<string, unknown> | undefined) ?? {}), model: modelName } } as never
      }
      if (modelAction === 'list') {
        const records = queryRecords({ kind: 'map-model' })
        const modelLines = ['═══ 地图模型（' + records.length + '）═══', '']
        for (const record of records) modelLines.push('  ' + record.name + '（v' + record.version + '）')
        if (records.length === 0) modelLines.push('  （空：用 mapModel:"save" + modelName 保存）')
        return { result: modelLines.join('\n'), value: { models: records.map((item) => ({ name: item.name, version: item.version })) } } as never
      }
      if (modelAction !== '') throw new CalcError('unknown_argument', '不认识的 mapModel 动作「' + modelAction + '」', '可用：save / load / list。')
      /** 预存真实地球（历史时期）：给 earthEra 时优先，否则走随机大陆。 */
      if (typeof args['earthEra'] === 'string' && (args['earthEra'] as string).trim() !== '') {
        const earthData = dataOf<EarthMapsFile>('earth-maps', 'earth-maps.json', { continents: [], erasData: {} })
        const earth = renderEarthMap(earthData, {
          era: args['earthEra'] as string,
          width: num(args, 'mapWidth'),
          height: num(args, 'mapHeight'),
          asciiWidth: num(args, 'asciiWidth'),
        })
        const earthValue = { era: earth.era, name: earth.name, powers: earth.powers, landRatio: earth.landRatio, ascii: earth.ascii }
        const earthExport = str(args, 'export') ?? ''
        if (earthExport === 'txt' || earthExport === 'md' || earthExport === 'json') {
          const file = exportMapFile(earthValue as unknown as Record<string, unknown>, earthExport, String(earth.era))
          return { result: earth.ascii + '\n\n已导出：' + file, value: { ...earthValue, exportPath: file } } as never
        }
        return { result: earth.ascii, value: earthValue } as never
      }
      const verticalArg = typeof args['vertical'] === 'string' ? (args['vertical'] as 'none' | 'default' | 'full') : undefined
      const verticalLayersArg = args['verticalLayers'] !== undefined ? (args['verticalLayers'] as { underground?: number; air?: number; shells?: number }) : undefined
      const focusQueryArg = args['focusQuery'] !== undefined ? (args['focusQuery'] as { x: number; y: number; radius?: number; zoom?: number; layers?: number }) : undefined
      const verticalPointArg = args['verticalPoint'] !== undefined ? (args['verticalPoint'] as { x: number; y: number; layers?: number }) : undefined
      const result = generateWorldMap({ topology: args['worldTopology'] === 'plane' ? 'plane' : 'sphere', planetRadiusKm: num(args, 'planetRadiusKm'), distance: args['mapDistance'] !== undefined ? (args['mapDistance'] as { from: { x: number; y: number }; to: { x: number; y: number } }) : undefined, width: num(args, 'mapWidth'), height: num(args, 'mapHeight'), seed: num(args, 'mapSeed') ?? num(args, 'seed'), seaLevel: num(args, 'seaLevel'), mountainScale: num(args, 'mountainScale'), riverCount: num(args, 'riverCount'), nationCount: num(args, 'nationCount'), mineralDensity: num(args, 'mineralDensity'), edits: Array.isArray(args['edits']) ? (args['edits'] as Array<Record<string, unknown>>).map((edit) => ({ x: Number(edit['x'] ?? 0), y: Number(edit['y'] ?? 0), ...(edit['height'] !== undefined ? { height: Number(edit['height']) } : {}), ...(edit['seaLevel'] !== undefined ? { seaLevel: Number(edit['seaLevel']) } : {}), ...(edit['nation'] !== undefined ? { nation: Number(edit['nation']) } : {}), ...(edit['mineral'] !== undefined ? { mineral: Number(edit['mineral']) } : {}) })) : undefined, climate: bool(args, 'climate') === true, globalMeanK: num(args, 'globalMeanK'), greenhouseK: num(args, 'greenhouseK'), ascii: bool(args, 'ascii') !== false, asciiWidth: num(args, 'asciiWidth'), asciiHeight: num(args, 'asciiHeight'), focusRegions: Array.isArray(args['focusRegions']) ? (args['focusRegions'] as Array<Record<string, unknown>>).map((region) => ({ ...(typeof region['name'] === 'string' ? { name: region['name'] } : {}), x: Number(region['x'] ?? 0), y: Number(region['y'] ?? 0), ...(region['radius'] !== undefined ? { radius: Number(region['radius']) } : {}), ...(region['detail'] !== undefined ? { detail: Number(region['detail']) } : {}) })) : undefined, vertical: verticalArg, verticalLayers: verticalLayersArg, focusQuery: focusQueryArg, verticalPoint: verticalPointArg, maxElevationM: num(args, 'maxElevationM'), starMass: num(args, 'starMass'), orbitAU: num(args, 'orbitAU'), albedo: num(args, 'albedo') })
      const lines = ['═══ 全球地图（中等精度）═══', '']
      for (const note of result.notes) lines.push('  ' + note)
      /** 气候层：value 里有，文本也要给（否则用户以为没生成）。 */
      if (result.climate !== undefined) {
        lines.push('', '【气候层】')
        lines.push('  分区：' + Object.entries(result.climate.zoneShare).map(([zone, share]) => zone + ' ' + (share * 100).toFixed(0) + '%').join('；'))
        lines.push('  可耕率 ' + (result.climate.arableRatio * 100).toFixed(1) + '%（约 ' + Math.round(result.climate.arableKm2).toLocaleString('en-US') + ' km²）')
        /** 生物群落：占比 + 每种 NPP 与最大承载人口（P1 生态层）。 */
        if (result.climate.biomeShare !== undefined) {
          lines.push('  生物群落：' + Object.entries(result.climate.biomeShare).map(([biome, share]) => biome + ' ' + (share * 100).toFixed(0) + '%').join('；'))
          for (const entry of result.climate.biomes) {
            lines.push('    · ' + entry.name + '：NPP ' + entry.nppKgC.toExponential(2) + ' kg C/yr，最大承载 ' + (entry.capacityPeople / 1e8).toFixed(1) + ' 亿人')
          }
        }
        /** 全球生态承载力（能量金字塔）。 */
        if (result.climate.ecosystem !== undefined) {
          lines.push('  生态承载力：' + result.climate.ecosystem.verdict + '——' + result.climate.ecosystem.note + '（NPP ' + result.climate.ecosystem.netPrimaryProduction.toExponential(2) + ' kg C/yr）')
        }
        for (const note of result.climate.notes) lines.push('  ' + note)
      }
      /** 垂向多层摘要（vertical !== none 才有）：每类只报层数/分辨率/体积，不把整张字符图贴进文本。 */
      if (result.vertical !== undefined) {
        const v = result.vertical
        lines.push('', '【垂向多层 vertical=' + v.mode + '】')
        if (v.underground !== undefined) {
          lines.push('  地下 ' + v.underground.layers + ' 层（' + v.underground.width + '×' + v.underground.height + '，深度步长 ' + v.underground.depthStepM.toFixed(0) + ' m）：出露占比 ' + v.underground.exposedFraction.map((f) => (f * 100).toFixed(1) + '%').join(' / '))
          lines.push('  图例：' + Object.entries(v.underground.legend).map(([k, label]) => k + '=' + label).join(' ') + '，. = 未出露')
        }
        if (v.air !== undefined) {
          lines.push('  空中 ' + v.air.layers + ' 层（' + v.air.width + '×' + v.air.height + '，标高 H=' + v.air.model.scaleHeightM.toFixed(0) + ' m，层高系数 ' + v.air.layerFactors.map((f) => f + 'H').join('/') + '）：气压档位 ' + Object.entries(v.air.legend).map(([k, label]) => k + ' ' + label).join(' '))
        }
        if (v.shells !== undefined) {
          lines.push('  球壳 ' + v.shells.layers + ' 层（' + v.shells.width + '×' + v.shells.height + '）：半径比 ' + v.shells.radiusRatios.map((r) => r.toFixed(2)).join('/') + '，可见陆面占比 ' + v.shells.visibleFraction.map((f) => (f * 100).toFixed(2) + '%').join(' / '))
        }
        if (v.topics !== undefined) lines.push('  专题：矿产逐格标记 mineralsPacked（' + v.topics.width + '×' + v.topics.height + '，' + v.topics.mineralsPacked.length + ' 字符；矿种 ' + v.topics.mineralKinds.join('/') + '）')
        if (v.point !== undefined) {
          const pt = v.point
          lines.push('  单点 (' + pt.x + ',' + pt.y + ') 海拔 ' + pt.elevationM.toFixed(0) + ' m')
          lines.push('  地层（岩性/深度 m）：' + pt.strata.map((sp) => sp.lithology + '@' + sp.depthM.toFixed(0)).join(' '))
          lines.push('  空中（高度 m / 压力 Pa / 温度 K / 密度 kg/m³）：' + pt.altitude.map((ap) => ap.altitudeM.toFixed(0) + 'm ' + ap.pressurePa.toFixed(1) + 'Pa ' + ap.temperatureK.toFixed(1) + 'K ' + ap.densityKgM3.toFixed(4)).join('；'))
        }
      }
      if (result.focusQuery !== undefined) {
        const fq = result.focusQuery
        lines.push('', '【局部高精度 focusQuery（' + fq.cols + '×' + fq.rows + '，zoom=' + fq.zoom + '，列密度 ' + fq.densityRatio.toFixed(2) + '×）】')
        lines.push(fq.note)
        lines.push('', fq.ascii)
        if (fq.undergroundCrossSection !== undefined && fq.undergroundCrossSection.length > 0) {
          lines.push('', '地下剖面（中心行，' + fq.undergroundCrossSection.length + ' 层；每层一行 RLE，decodeRleRows 解码）：')
          for (let li = 0; li < fq.undergroundCrossSection.length; li += 1) lines.push('  L' + li + ' ' + fq.undergroundCrossSection[li])
        }
      }
      if (result.ascii !== undefined) lines.push('', result.ascii)
      if (Array.isArray(result.focusMaps) && result.focusMaps.length > 0) {
        lines.push('', '【局部精细（多尺度）】')
        for (const focus of result.focusMaps) {
          lines.push('', '· ' + focus.name + '（x=' + focus.x + ', y=' + focus.y + '）')
          lines.push(focus.ascii)
        }
      }
      const mapExport = str(args, 'export') ?? ''
      /** SVG：矢量地图（无限缩放、可编辑），支持 viewBox 局部放大。 */
      if (mapExport === 'svg') {
        const viewBox = Array.isArray(args['viewBox']) && (args['viewBox'] as unknown[]).length === 4
          ? (args['viewBox'] as number[]).map(Number) as [number, number, number, number]
          : undefined
        const svg = renderMapSvg({
          width: result.width,
          height: result.height,
          heights: result.heights,
          land: result.heights.map((row, y) => row.map((_v, x) => result.terrain[y]?.[x] !== 'ocean')),
          nations: result.nations,
          rivers: result.rivers,
          minerals: result.minerals,
          kmPerCell: (2 * Math.PI * (num(args, 'planetRadiusKm') ?? 6371)) / result.width,
          /** 用实际海平面（分位数阈值）——色带靠它相对化，否则陆地会被画成海。 */
          seaLevel: result.seaLevelUsed,
        }, {
          width: num(args, 'svgWidth'),
          viewBox,
          graticule: bool(args, 'graticule') !== false,
          labels: bool(args, 'svgLabels') !== false,
          minerals: bool(args, 'svgMinerals') !== false,
        })
        const svgFile = exportMapFile({ svg, ascii: svg, notes: ['世界地图 SVG（矢量）'] }, 'svg', String(args['mapSeed'] ?? 'random'))
        const info = [
          '═══ 世界地图 SVG（矢量）═══',
          '',
          '  画布 ' + svg.length + ' 字节｜网格 ' + result.width + '×' + result.height + '｜' + (viewBox !== undefined ? '视图窗口 [' + viewBox.join(', ') + ']（局部放大）' : '全图'),
          '  要素：等高分层色带 + 等高线 + 河流 + 国界 + 矿产点 + 经纬网格 + 国家注记 + 比例尺 + 指北针',
          '  ★ 矢量：任意放大不糊；SVG 可直接在浏览器/设计工具里改色与标注。',
          '',
          '已导出：' + svgFile,
        ].join('\n')
        return { result: info, value: { svg, exportPath: svgFile, width: result.width, height: result.height, viewBox: viewBox ?? null } } as never
      }
      if (mapExport === 'txt' || mapExport === 'md' || mapExport === 'json') {
        const file = exportMapFile(result as unknown as Record<string, unknown>, mapExport, String(args['mapSeed'] ?? 'random'))
        lines.push('', '已导出：' + file)
        return { result: lines.join('\n'), value: { ...result, exportPath: file } } as never
      }
      /** ascii / asciiBorders / focusMaps 都保留在 value（程序画图要用）。 */
      return { result: lines.join('\n'), value: result } as never
    }

    case 'world-build': {
      const result = buildWorldProfile({ planetMass: num(args, 'planetMass'), planetRadius: num(args, 'planetRadius'), orbitAU: num(args, 'orbitAU'), starMass: num(args, 'starMass'), rotationHours: num(args, 'rotationHours'), obliquityDeg: num(args, 'obliquityDeg'), initialPopulation: num(args, 'initialPopulation'), muPerPerson: num(args, 'muPerPerson'), useMap: bool(args, 'useMap') === true, mapSeed: num(args, 'mapSeed') })
      const lines = ['═══ 完整世界画像 ═══', '']
      for (const note of result.notes) lines.push('  ' + note)
      lines.push('', '  ★ 瓶颈：' + result.bottleneck)
      return { result: lines.join('\n'), value: result } as never
    }

    case 'crosscheck': {
      /** 跨模块对账：按 crosschecks.json 跑两侧并比对。 */
      const file = dataOf<{ checks?: CrosscheckItem[] }>('crosschecks', 'crosschecks.json', { checks: [] })
      const items = Array.isArray(file) ? (file as unknown as CrosscheckItem[]) : (file.checks ?? [])
      const only = str(args, 'checkId') ?? ''
      const selected = only === '' ? items : items.filter((item) => item.id === only)
      const results = runCrosschecks(selected, (op, params) => {
        const outcome = dispatchNew(op, params as Record<string, unknown>)
        return outcome === null ? null : (outcome as { value?: unknown }).value ?? null
      })
      const lines = ['═══ 跨模块对账（' + results.length + ' 项）═══', '']
      for (const item of results) {
        const mark = item.verdict === 'match' ? '✓' : item.verdict === 'drift' ? '✗ 不一致' : '⚠ 取不到值'
        lines.push('  ' + mark + '  ' + item.label + '：a=' + (item.a === null ? '-' : item.a.toPrecision(6)) + ' / b=' + (item.b === null ? '-' : item.b.toPrecision(6)) + '  ' + item.note)
      }
      const drifted = results.filter((item) => item.verdict === 'drift').length
      const errors = results.filter((item) => item.verdict === 'error').length
      lines.push('', '  汇总：一致 ' + (results.length - drifted - errors) + ' / 不一致 ' + drifted + ' / 取不到 ' + errors)
      return { result: lines.join('\n'), value: { results, drifted, errors } } as never
    }

    case 'simulate': {
      const result = simulateSystemDynamics({ stocks: (args['stocks'] ?? {}) as never, flows: (args['flows'] ?? {}) as never, dt: num(args, 'dt'), steps: num(args, 'simSteps') })
      const lines = ['═══ 系统动力学（存量/流量）═══', '']
      for (const [name, points] of Object.entries(result.series)) {
        const peak = result.peaks[name]
        const last = points[points.length - 1]
        lines.push('  ' + name + '：初 ' + points[0].value.toFixed(1) + ' → 末 ' + last.value.toFixed(1) + '（峰值 ' + peak.value.toFixed(1) + ' @ t=' + peak.t + '）')
      }
      for (const note of result.notes) lines.push('  ' + note)
      return { result: lines.join('\n'), value: result } as never
    }

    /**
     * 本地内核（双体架构）：sympy/scipy 能力走 Python 进程，JSON-RPC over stdio。
     *
     * ⚠ 这是**异步**的：dispatchNew 签名是同步，但 tool 层已经
     * `await Promise.resolve(...)`，所以这里返回 Promise 也能被正确等待。
     * 常驻进程让第二次调用从 ~930 ms 降到 ~5 ms（实测）。
     */
    /**
     * 路由诊断：说明一个表达式会被分到哪个域、走哪条代数路径、该交给谁算。
     *
     * 纯只读，不做计算 —— 路由只选择，耦合只传递。
     */
    case 'route': {
      const source = str(args, 'expression') ?? str(args, 'expr') ?? ''
      if (source === '') {
        throw new CalcError('missing_params', 'route 需要 expression', '例如 {operation:"route", expression:"x^2-5x+6"}。')
      }
      const domain = routeDomain(source)
      const typed = dispatchType(source)
      const verb = (str(args, 'capability') ?? str(args, 'verb') ?? '').trim().toLowerCase()
      const symbolic = verb === '' ? null : resolveSymbolic(verb)
      const lines = [
        '═══ 路由诊断 ═══',
        '',
        '  表达式：' + source,
        '  计算域：' + domain.domain + '（' + domain.reason + '）',
        '  系数类型：' + typed.coefficient + ' → 代数路径 ' + typed.path,
      ]
      if (symbolic !== null) {
        lines.push('  符号路由：' + symbolic.requested + ' → ' + symbolic.capability + '（' + symbolic.engine + '）'
          + (symbolic.fallback === undefined ? '' : '，回退 ' + symbolic.fallback))
      } else if (verb !== '') {
        const pool = [...Object.keys(SYMBOLIC_ROUTES), ...FALLBACK_CAPABILITIES]
        const near = suggestNames(verb, pool, 3)
        lines.push('  符号路由：' + verb + ' 不在统一动词表内'
          + (near.length === 0 ? '（也没有相近名字，可传 operation:"kernel" 直调内核）' : '（相近：' + near.join('、') + '）'))
      }
      lines.push('', '  判定步骤：' + domain.trace.join(' / '))
      lines.push('  类型步骤：' + typed.trace.join(' / '))
      /**
       * 任务分诊：只有整句自然语言才认路。
       *
       * 纯符号输入（`3 kg*m/s^2`、`x^2-5x+6`）已经有计算域答案，
       * 再塞「走直答路线」只是噪音；带汉字的整句才需要知道该走哪条路、
       * 下一步调哪个 operation。
       */
      const triage = looksLikeProse(source) ? triageTask(source) : undefined
      if (triage !== undefined) {
        lines.push('', '  ' + renderTriage(triage))
      }
      /**
       * 域判定带 LRU 缓存（`features/routing/cache.ts`）。
       * 把命中情况放进 value —— 排查「同一表达式两次判定不同」时用得着；
       * 不写进正文，路由诊断的正文该保持干净。
       */
      const routeCache = routeCacheStats()
      return {
        result: lines.join('\n'),
        value: { domain, type: typed, symbolic, triage: triage ?? null, cache: routeCache },
      } as never
    }

    /**
     * 融合校验：符号解与数值解各算一遍，按量级分级容差比对。
     *
     * 不篡改结果 —— 只报差多少，由调用方决定信谁。
     */
    case 'verify': {
      const a = num(args, 'symbolic')
      const b = num(args, 'numeric')
      if (a === undefined || b === undefined) {
        throw new CalcError('missing_params', 'verify 需要 symbolic 与 numeric 两个数值', '例如 {operation:"verify", symbolic:0.4596976941, numeric:0.45969769413}。')
      }
      const verdict = verifyPair(a, b, {
        magnitude: num(args, 'magnitude'),
        conditionNumber: num(args, 'conditionNumber'),
        singular: bool(args, 'singular') === true,
      })
      const lines = [
        '═══ 融合校验 ═══',
        '',
        '  符号解 a = ' + String(a) + '，数值解 b = ' + String(b),
        '  绝对差 = ' + verdict.absDiff.toExponential(3) + '，相对差 = ' + verdict.relDiff.toExponential(3),
        '  容差档 = ' + verdict.tolerance.band,
        verdict.absDiff === verdict.absDiff
          ? '  容差 = ' + (verdict.tolerance.abs === undefined ? '-' : verdict.tolerance.abs.toExponential(1))
            + ' / ' + (verdict.tolerance.rel === undefined ? '-' : verdict.tolerance.rel.toExponential(1))
          : '  容差 = 不比对',
        '',
        '  结论：' + (verdict.verdict === 'pass' ? '通过' : verdict.verdict === 'fail' ? '不一致' : '不可互验') + ' —— ' + verdict.note,
      ]
      return { result: lines.join('\n'), value: verdict, ok: verdict.verdict !== 'fail' } as never
    }

    /**
     * 编排：把多个能力连成显式 DAG，前一步输出经引用喂给后一步。
     *
     * workflow 声明「哪一步用哪个 operation、参数里哪些值来自前序输出」；
     * 依赖由 needs 或参数里的 {{步骤.字段}} 引用推断，本层只做拓扑排序与传递。
     */
    case 'pipeline': {
      return runPipelineSpec(args) as never
    }

    case 'kernel': {
      const capability = str(args, 'capability') ?? ''
      if (capability === '') {
        throw new CalcError('missing_params', 'kernel 需要 capability', '例如 {operation:"kernel", capability:"integrate", expr:"sin(x)", var:"x", from:0, to:1}。')
      }
      if (capability === 'health') {
        return kernelHealth().then((health) => ({
          result:
            '内核健康：Python ' + String(health.python ?? '?') + '，契约 ' + String(health.contract ?? '?') +
            (contractCompatible(health.contract) ? '（与插件 ' + KERNEL_CONTRACT + ' 兼容）' : '（与插件 ' + KERNEL_CONTRACT + ' 不兼容）'),
          value: health,
        })) as never
      }
      if (capability === 'capabilities') {
        /**
         * 能力查询即 help：传 query 只回匹配项（能力名/说明/领域子串），
         * 调用方按需问，不必把 70+ 能力的参数表读进上下文。
         */
        const keyword = (str(args, 'query') ?? '').trim()
        return kernelCapabilities(keyword === '' ? undefined : keyword).then((info) => {
          const caps = (info as { capabilities?: Record<string, unknown> }).capabilities ?? {}
          const list = Object.keys(caps)
          const total = Number((info as { total?: number }).total ?? list.length)
          if (keyword !== '' && list.length === 0) {
            return {
              result: '内核能力里没有匹配「' + keyword + '」的项（共 ' + String(total) + ' 个能力）。换个关键词，或省略 query 取全部。',
              value: info,
            }
          }
          const head =
            keyword === ''
              ? '内核能力（' + String(list.length) + '）'
              : '内核能力匹配「' + keyword + '」（' + String(list.length) + '/' + String(total) + '）'
          return { result: head + '：' + list.join('、'), value: info }
        }) as never
      }
      /**
       * 参数透传：内核 14 个能力的参数名与工具参数名不完全一致
       * （expression/variable/degree 是别名），且不能把 operation/calls/precision
       * 这些工具级字段送进内核——用白名单，不用黑名单。
       */
      const kernelKeys = new Set([
        'expr', 'var', 'from', 'to', 'order', 'equation', 'func', 'at', 'op', 'matrix',
        'data', 'dataY', 'x', 'ci', 'vars', 'initial', 'bounds', 'maximize', 'bracket',
        'n', 'k', 'y', 'inverse', 'system', 't0', 't1', 'samples',
        'transition', 'points', 'sizes', 'output', 'input',
        'tensor', 'rank', 'signal', 'dictionary', 'sparsity', 'kernel', 'rhs', 'nodes',
        'a', 'b', 'c', 'alpha', 'elements', 'relations',
        'observations', 'y0', 'x0', 'p0', 'q', 'r', 'h', 'step_size', 'burn', 'queryPoint', 'model',
        'sill', 'range', 'nugget', 'times', 'events', 'times2', 'events2', 'point',
        'factors', 'fraction', 'levels', 'steps', 'iterations', 'bandwidth', 'logpdf', 'clauses', 'varCount', 'treated',
        'polyA', 'polyB', 'moduli', 'residues', 'modulus', 'phi',
        'control', 'post', 'instrument', 'source', 'left', 'right', 'qx', 'rate', 'age',
        'p', 'm', 'e', 'point1', 'point2', 'spot', 'strike', 'time', 'volatility',
        'cashflows', 'payoff', 'payoff2', 'map', 'parameter', 'joint', 'error_rate',
        'cutoff', 'algebra', 'metric', 'coords', 'groups', 'clauses1', 'clauses2',
        'design', 'qMatrix', 'rMatrix', 'probabilities', 'atPoint', 'samplePoints', 'labels',
        'polynomials', 'monomialOrder', 'target', 'objects', 'morphisms', 'composition', 'facets',
        'premises', 'proofSteps', 'generators',
        'poly', 'primeP',
        'sourceNode', 'sinkNode', 'hessian', 'linear', 'ineq', 'ineqB', 'lower',
        'dimension', 'scramble', 'level', 'covariates', 'gridN',
        'matA', 'vecB', 'nodesX', 'nodesY', 'evalAt', 'method', 'nIter', 'hSeq', 'errSeq', 'valSeq', 'orderP', 'tol', 'maxIter',
        'matrixB', 'colorCount', 'directed',
        'draws', 'effect', 'power', 'pvals', 'weights', 'nLags', 'link', 'evalAt',
        // number_theory 的 expr 兜底别名 / combinatorics 的数列输入
        'seq', 'value',
        'priorA', 'priorB', 'priorMean', 'priorSd', 'sigma', 'instruments', 'horizon', 'proportion',
        'mobius', 'mapPoint', 'path', 'term', 'sets', 'targetVar',
        // W8 敏感性与实验设计：Sobol/PCE/GP/MC、分数因子/RSM/D-最优/区组/析因
        'ranges', 'seed', 'degree', 'lengthScale', 'noise', 'runs', 'centerPoints', 'blocks',
        'values', 'dim', 'bins',
        'polygonA', 'polygonB', 'polygonSet', 'segmentA', 'segmentB', 'binCount', 'weightMode', 'lags',
        // W9 最优化（七个 op）与最优控制（六个 op）
        'cost', 'ineqMatrix', 'ineqVector', 'eqMatrix', 'eqVector', 'intVars',
        'objectives', 'paretoSamples', 'jobDurations', 'secondDurations', 'dueDates', 'machines',
        'domains', 'cspConstraints', 'limit',
        'stateGain', 'inputGain', 'rho', 'momentum', 'controlVar', 'uMax',
        'transitions', 'rewards', 'discount',
        // W10 机器学习扩 op 与张量分解 / 压缩感知
        'folds', 'startPoint', 'ridgeLambda', 'ranks', 'maxRank', 'tolerance',
        'tensorA', 'tensorB', 'modes', 'atoms', 'trials', 'delta',
        // W11 排队论 / 卡尔曼扩 / MCMC 扩 / 系统辨识扩
        'arrivalRate', 'serviceRate', 'servers', 'stateLevel', 'serviceCv',
        'arrivalRates', 'serviceRates', 'routingMatrix', 'birthRates', 'deathRates',
        'queueLength', 'responseTime', 'priorityRates', 'priorityServices',
        'transitionExpr', 'observationExpr', 'ukfAlpha', 'ukfBeta', 'ukfKappa', 'particles',
        'conditionals', 'sliceWidth', 'leapfrog', 'proposalMean', 'proposalSd', 'chains',
        'na', 'nc', 'blockRows',
        // W12 一阶逻辑与证明搜索：prover 的前提/结论/个体域/搜索上限
        'conclusion', 'domain', 'maxSteps',
        // W13 ODE 边界值/事件/特征值、FEM 网格与系数、积分方程正则化与基
        'event', 'bvp', 'sl', 'mesh', 'coefficients', 'exact', 'rounds', 'grading',
        'regLambda', 'regTol', 'quadWeights', 'basisA', 'basisB',
        'modeCount', 'levelCount', 'baseNodes',
        // W14 生存/可靠性/精算：分布族与参数、竞争风险、更换策略、偿付能力与多状态
        'family', 'shape', 'scale', 'causeCount', 'costFailure', 'costPreventive', 'mttr',
        'timeAt', 'assets', 'liabilities', 'liabVol', 'confidence', 'stateNames', 'transRates',
        // W15 表示论/李理论/微分几何：特征标表阶数、表示部分、自旋、测地线初速、向量场分量、1-形式
        'symmetricOrder', 'parts', 'lambda', 'mu', 'j', 'velocity', 'vector', 'fieldX', 'fieldY', 'form',
        // W16 拓扑/范畴/格论/泛函分析/理想与 p-进：复形数据、偏序与格、函子与自然变换、算子与理想
        'cells',
        'boundaryMaps',
        'maxDistance',
        'poset',
        'posetA',
        'posetB',
        'fMap',
        'gMap',
        'functorObjects',
        'functorMorphisms',
        'targetMorphisms',
        'targetComposition',
        'functors',
        'components',
        'diagram',
        'wordA',
        'wordB',
        'maxWordLength',
        'monadMap',
        'vectors',
        'dualVector',
        'idealGenerators',
        'idealA',
        'idealB',
        'member',
        'rational',
        'character',
        's',
        'terms',
        'seriesLength',
        'localDegree',
        // W17 信号与信息论：窗函数参数、频响频率点、KL/码字/信源符号/失真与 ZN 整定
        'windowName',
        'windowParam',
        'frequencies',
        'qProbabilities',
        'bits',
        'symbols',
        'freqs',
        'distortion',
        'sourceVar',
        'ku',
        'tu',
        'd',
        // W18 博弈、金融与密码：洛伦兹参数与截面、Shapley 联盟值、Nim 堆、蒙特卡洛次数、
        // SDE 与利率模型参数、DH 双方私钥、sha256 输入文本；dt 同时供 dynamics 的积分步长
        'lorenzSigma',
        'lorenzRho',
        'lorenzBeta',
        'section',
        'players',
        'coalitionValues',
        'piles',
        'simulations',
        'sdeType',
        'rateModel',
        'speed',
        'longRate',
        'optionType',
        'riskHorizon',
        'privateA',
        'privateB',
        'drift',
        'dt',
        'text',
        // W19 其余小项：区间端点/进制/舍入文本、模糊关系与推理、粗糙集等价类与决策表、
        // 因果潜在结果与 DAG 结点、倾向得分处理指示、断点回归坐标、反驳次数、分形相似比与变换
        'intervalA',
        'intervalB',
        'valueText',
        'fromBase',
        'toBase',
        'digits',
        'roundMode',
        'relationA',
        'relationB',
        'ruleStrengths',
        'ruleCenters',
        'equivalence',
        'targetSet',
        'decisionTable',
        'outcomes',
        'treatment',
        'outcome',
        'treatmentBinary',
        'runningX',
        'runningY',
        'refutations',
        'ratios',
        'transforms',
        'axiom',
        'rules',
  // W19 收尾：survival 的分布名别名、ZN 终极增益/周期别名
  'dist', 'ultimateGain', 'ultimatePeriod',
        'edges',
        'span',
        'width',
        'height',
        'centerReal',
        'centerImag',
        'cReal',
        'cImag',
        'keyHex',
        'plainHex',
        'cipherHex',
        'taps',
        'errors',
        'basis',
        'scales',
        'perplexity',
        'frames',
        'coupling',
        'constraints',
        'links',
        'nodeLabels',
        'message',
        'nsym',
        'errorValues',
])
      // degree 不再改写成 order：PCE/doe 需要真.degree（内置 regression 走 non-kernel 分支不受影响）
      const aliases: Record<string, string> = { expression: 'expr', variable: 'var' }
      const rawArgs = args as Record<string, unknown>
      const callArgs: Record<string, unknown> = {}
      for (const key of Object.keys(rawArgs)) {
        const target = aliases[key] ?? key
        if (kernelKeys.has(target) && rawArgs[key] !== undefined) callArgs[target] = rawArgs[key]
      }
      /**
       * M4 降级：内核不可用时回退内置能力。
       *
       * 只回退**语义真等价**的四项。dsolve/series/limit/linalg… 内置没有对应物，
       * 硬回退会让调用方拿到「看起来对」的错结果——宁可报 unavailable（不猜）。
       */
      const builtinFallback: Record<string, { operation: string; map: (a: Record<string, unknown>) => Record<string, unknown>; unsupported?: (a: Record<string, unknown>) => boolean }> = {
        integrate: {
          operation: 'integral',
          map: (a) => ({ expression: a['expr'], variable: a['var'], from: a['from'], to: a['to'] }),
        },
        differentiate: {
          operation: 'derivative',
          map: (a) => ({ expression: a['expr'], variable: a['var'], degree: a['order'] }),
        },
        simplify: { operation: 'simplify', map: (a) => ({ expression: a['expr'] }) },
        /** 内置 solve 要求等号；内核 solve 允许只写表达式（默认 =0），回退时要补上。 */
        solve: {
          operation: 'solve',
          map: (a) => ({ expression: a['equation'] ?? (String(a['expr'] ?? '') + '=0'), variable: a['var'] }),
        },
      }
      return assertKernelCapability(capability)
        .then(() => kernelCall(capability, callArgs))
        .then((outcome) => {
          const note = kernelContractNote
          kernelContractNote = null
          const base = {
            result: '内核（' + outcome.engine + '）：' + outcome.value + (outcome.numeric !== null ? '（≈ ' + String(outcome.numeric) + '）' : ''),
            value: outcome,
          }
          /** 内核自己的提示（如 mpc 的「控制量被 uMax 截断」）必须一起带出，否则调用方会把截断解当无约束最优。 */
          const innerNotice = typeof outcome.notice === 'string' ? outcome.notice : ''
          const scaleNote = kernelScaleNotice(capability, callArgs)
          const merged = [innerNotice, scaleNote, note ?? ''].filter((item) => item !== '').join('\n')
          return merged === '' ? base : { ...base, notice: merged }
        })
        .catch((error: unknown) => {
          if (error instanceof CalcError && error.type === 'unavailable') {
            const fallback = builtinFallback[capability]
            if (fallback !== undefined && !(fallback.unsupported?.(callArgs) ?? false)) {
              const outcome = dispatchNew(fallback.operation, fallback.map(callArgs)) as { result?: string; value?: unknown }
              return {
                result: String(outcome.result ?? ''),
                value: outcome.value,
                notice:
                  '本地内核不可用，已回退内置 ' + fallback.operation +
                  '（符号能力可能降级为数值/近似；装 Python + sympy 可恢复完整能力）',
              }
            }
          }
          throw error
        }) as never
    }

    case 'optimize': {
      /**
       * csp（有限域约束满足）在内核里实现（回溯 + 前向检验）；内置 optimize 只解线性规划。
       * 若把 csp 塞进 LP 分支，domains/cspConstraints 会被静默忽略，返回一个"有解"的假答案。
       */
      if (args['domains'] !== undefined || args['cspConstraints'] !== undefined) {
        const cspArgs: Record<string, unknown> = { op: 'csp' }
        if (args['domains'] !== undefined) cspArgs['domains'] = args['domains']
        if (args['cspConstraints'] !== undefined) cspArgs['cspConstraints'] = args['cspConstraints']
        if (args['limit'] !== undefined) cspArgs['limit'] = args['limit']
        return assertKernelCapability('optimize')
          .then(() => kernelCall('optimize', cspArgs))
          .then((outcome) => {
            const base: Record<string, unknown> = { result: '内核（' + outcome.engine + '）：' + outcome.value, value: outcome }
            if (typeof outcome.notice === 'string' && outcome.notice !== '') base['notice'] = outcome.notice
            return base
          }) as never
      }
      const result = optimize({ objective: str(args, 'objective'), opType: args['opType'] === 'min' ? 'min' : 'max', constraints: (args['constraints'] ?? {}) as never, variables: (args['lpVariables'] ?? {}) as never, integers: strList(args, 'integers') })
      /** 无可行解不是「算不出」，是「约束互相冲突」——按反馈给 no_solution 错误体。 */
      if (!result.feasible) throw new CalcError('no_solution', '线性规划无可行解：约束互相冲突（如某资源上限低于最低需求）', '检查 constraints 的 min 是否大于 max；放宽或删除冲突约束。')
      const lines = ['═══ 线性规划（有解）═══']
      for (const note of result.notes) lines.push('  ' + note)
      return { result: lines.join('\n'), value: result } as never
    }

    case 'data': {
      /** 统一数据层：put/get/query/lineage/stats/export/import。 */
      const action = str(args, 'dataAction') ?? (typeof args['action'] === 'string' ? (args['action'] as string) : 'stats')
      if (action === 'put') {
        const record = putRecord({ kind: String(args['kind'] ?? 'note'), name: String(args['name'] ?? ''), tags: strList(args, 'tags') ?? [], refs: strList(args, 'refs') ?? [], payload: args['payload'] })
        return { result: '已写入 ' + record.id + '（v' + record.version + '）', value: record } as never
      }
      if (action === 'get') {
        const id = str(args, 'id') ?? (str(args, 'name') !== undefined ? String(args['kind'] ?? 'note') + ':' + String(str(args, 'name')) : '')
        /** 带 dataVersion 时取历史版本（借鉴双时态库）。 */
        const record = typeof args['dataVersion'] === 'number' ? getRecordVersion(id, args['dataVersion'] as number) : getRecord(id)
        return { result: record === null ? '没有这条记录：' + id : JSON.stringify(record, null, 1), value: { record } } as never
      }
      if (action === 'search') {
        /** search 的别名：nameContains 也能当关键词（schema 两个都收）。 */
        const keyword = str(args, 'query') ?? str(args, 'nameContains') ?? ''
        const hits = searchRecords(keyword, num(args, 'limit') ?? 10)
        const lines = ['═══ 数据检索「' + keyword + '」（' + hits.length + ' 条）═══']
        for (const hit of hits) lines.push('  ' + hit.record.id + '  [' + hit.record.kind + ']  分数 ' + hit.score.toFixed(2))
        return { result: lines.join('\n'), value: { keyword, hits: hits.map((h) => ({ id: h.record.id, score: h.score })) } } as never
      }
      if (action === 'query') {
        const rows = queryRecordsCached({ kind: str(args, 'kind'), tag: str(args, 'tag'), nameContains: str(args, 'nameContains'), refsTo: str(args, 'refsTo') })
        const lines = ['═══ 数据查询（' + rows.length + ' 条）═══']
        for (const row of rows.slice(0, 50)) lines.push('  ' + row.id + '  v' + row.version + '  [' + row.kind + ']  ' + (row.tags.length > 0 ? row.tags.join('/') : '-'))
        return { result: lines.join('\n'), value: { count: rows.length, records: rows.map((r) => ({ id: r.id, kind: r.kind, name: r.name, version: r.version, tags: r.tags, refs: r.refs })) } } as never
      }
      if (action === 'lineage') {
        const id = str(args, 'id') ?? ''
        const result = lineage(id)
        const lines = ['═══ 血缘：' + id + ' ═══']
        lines.push('  上游（它引用的）：' + (result.upstream.length > 0 ? result.upstream.map((r) => r.id).join('、') : '无'))
        lines.push('  下游（引用它的）：' + (result.downstream.length > 0 ? result.downstream.map((r) => r.id).join('、') : '无'))
        return { result: lines.join('\n'), value: result } as never
      }
      if (action === 'export') {
        const json = exportRecords()
        return { result: json, value: { exported: true, json } } as never
      }
      if (action === 'import') {
        const count = importRecords(String(args['dataJson'] ?? '[]'))
        return { result: '导入 ' + count + ' 条', value: { imported: count } } as never
      }
      if (action === 'migrate') {
        const result = migrateLegacy()
        return { result: '迁移完成：workspace ' + result['workspace'] + ' 条，归档 ' + result['archive'] + ' 条，跳过 ' + result['skipped'] + ' 条（已存在）', value: result } as never
      }
      if (action === 'compact') {
        const result = compact(num(args, 'compactThreshold'))
        return { result: result.compacted ? '已压缩：' + result.before + ' 行 → ' + result.after + ' 行（旧档 .bak）' : '未到阈值，未压缩（' + result.before + ' 行）', value: result } as never
      }
      const stats = storeStats()
      const lines = ['═══ 数据层统计 ═══', '  记录 ' + stats.total + ' 条，累计版本 ' + stats.versions]
      for (const [kind, count] of Object.entries(stats.byKind)) lines.push('  ' + kind + '：' + count)
      return { result: lines.join('\n'), value: stats } as never
    }

    case 'diverge': {
      const base = (args['base'] ?? {}) as Record<string, unknown>
      const variant = (args['variant'] ?? {}) as Record<string, unknown>
      const toActors = (value: unknown): Array<{ id: string; wealth: number }> => Array.isArray(value) ? value.map((a) => ({ id: String((a as Record<string, unknown>)['id'] ?? ''), wealth: Number((a as Record<string, unknown>)['wealth'] ?? 0) })) : []
      const toEdges = (value: unknown): Array<{ from: string; to: string }> => Array.isArray(value) ? value.map((e) => ({ from: String((e as Record<string, unknown>)['from'] ?? ''), to: String((e as Record<string, unknown>)['to'] ?? '') })) : []
      const baseInput = { actors: toActors(base['actors']), edges: toEdges(base['edges']), steps: typeof base['steps'] === 'number' ? (base['steps'] as number) : undefined, seed: typeof base['seed'] === 'number' ? (base['seed'] as number) : undefined }
      const variantInput: Record<string, unknown> = {}
      if (Array.isArray(variant['actors'])) variantInput['actors'] = toActors(variant['actors'])
      if (Array.isArray(variant['edges'])) variantInput['edges'] = toEdges(variant['edges'])
      if (typeof variant['steps'] === 'number') variantInput['steps'] = variant['steps']
      if (typeof variant['seed'] === 'number') variantInput['seed'] = variant['seed']
      const result = runDiverge({ base: baseInput, variant: variantInput as never, threshold: num(args, 'threshold') })
      const lines = ['═══ 分支推演（两条时间线）═══', '']
      lines.push('  分歧年：' + (result.divergingYear === null ? '无（改动不足）' : '第 ' + result.divergingYear + ' 年'))
      lines.push('  终局最强：base=' + result.baseLeader + ' / variant=' + result.variantLeader)
      lines.push('  末日份额差 ' + result.finalShareGap.toFixed(3) + '，战争数差 ' + result.warGap)
      if (result.maxGapYear !== null) lines.push('  最大差异：第 ' + result.maxGapYear + ' 年，份额差 ' + result.maxGap.toFixed(3))
      for (const note of result.notes) lines.push('  ' + note)
      return { result: lines.join('\n'), value: result } as never
    }

    case 'conflict': {
      const actors = Array.isArray(args['actors']) ? (args['actors'] as Array<Record<string, unknown>>).map((a) => ({ id: String(a['id'] ?? ''), wealth: Number(a['wealth'] ?? 0) })) : []
      const edges = Array.isArray(args['edges']) ? (args['edges'] as Array<Record<string, unknown>>).map((e) => ({ from: String(e['from'] ?? ''), to: String(e['to'] ?? '') })) : []
      const result = runConflict({ actors, edges, steps: num(args, 'steps'), seed: num(args, 'seed') })
      const lines = ['═══ 冲突/贡赋模拟 ═══', '']
      lines.push('  最终排序：' + result.ranking.map((r, i) => (i + 1) + '. ' + r.id + '(' + r.wealth.toFixed(0) + ')').join('  '))
      lines.push('  战争 ' + result.wars + ' 次，付贡 ' + result.tributes + ' 次')
      lines.push('  最强：' + result.strongest + '，最弱：' + result.weakest)
      const losers = Object.entries(result.records).filter(([, v]) => v.losses > 0).map(([k, v]) => k + '(-' + v.losses + ')').join('、')
      if (losers !== '') lines.push('  战败方：' + losers)
      for (const note of result.notes) lines.push('  ' + note)
      return { result: lines.join('\n'), value: result } as never
    }

    case 'history': {
      let series = Array.isArray(args['series']) ? (args['series'] as Array<Record<string, unknown>>).map((p) => ({ year: Number(p['year'] ?? 0), value: Number(p['value'] ?? 0) })) : []
      let events = Array.isArray(args['events']) ? (args['events'] as Array<Record<string, unknown>>).map((e) => ({ year: Number(e['year'] ?? 0), label: String(e['label'] ?? ''), ...(e['kind'] !== undefined ? { kind: String(e['kind']) } : {}) })) : []
      /** 一站式：给 simulate 就先用冲突模型跑出「最强势力份额」序列与事件。 */
      const simArgs = args['simulate'] as Record<string, unknown> | undefined
      let simulation: Record<string, unknown> | null = null
      if (simArgs !== undefined && simArgs !== null && typeof simArgs === 'object') {
        const sim = runConflictSeries({ actors: Array.isArray(simArgs['actors']) ? (simArgs['actors'] as Array<Record<string, unknown>>).map((a) => ({ id: String(a['id'] ?? ''), wealth: Number(a['wealth'] ?? 0) })) : [], edges: Array.isArray(simArgs['edges']) ? (simArgs['edges'] as Array<Record<string, unknown>>).map((e) => ({ from: String(e['from'] ?? ''), to: String(e['to'] ?? '') })) : [], steps: typeof simArgs['steps'] === 'number' ? (simArgs['steps'] as number) : undefined, seed: typeof simArgs['seed'] === 'number' ? (simArgs['seed'] as number) : undefined })
        series = sim.leaderShare
        events = sim.events
        simulation = { events: sim.events.length, finalHhi: sim.concentration[sim.concentration.length - 1].hhi }
      }
      const result = buildEpochs({ series, events, minEpochYears: num(args, 'minEpochYears'), threshold: num(args, 'historyThreshold'), smoothing: num(args, 'smoothing') })
      const crises = detectCrises(series, { dropRatio: num(args, 'crisisDrop') ?? 0.2 })
      const lines = ['═══ 历史纪元划分 ═══', '']
      if (simulation !== null) lines.push('  [模拟] 冲突事件 ' + simulation['events'] + ' 次，末态集中度 ' + Number(simulation['finalHhi']).toFixed(2), '')
      for (const epoch of result.epochs) lines.push('  ' + epoch.startYear + ' — ' + epoch.endYear + ' 年：' + epoch.turn + '（' + epoch.events.map((e) => e.label).join('、') + '）')
      lines.push('', '  转折年：' + (result.turningPoints.length > 0 ? result.turningPoints.join('、') : '无'))
      if (crises.length > 0) lines.push('  危机年：' + crises.slice(0, 8).map((c) => c.year + '（' + c.detail + '）').join('；'))
      for (const note of result.notes) lines.push('  ' + note)
      return { result: lines.join('\n'), value: { ...result, crises, simulation } } as never
    }

    case 'backtrace': {
      const formulas = dataOf<Array<Record<string, unknown>>>('formulas', 'formulas.json', [])
      const target = str(args, 'target') ?? ''
      if (target.trim() === '') throw new CalcError('missing_params', 'backtrace 需要 target（目标描述）', '例如 {operation:"backtrace", target:"这座窑一天烧多少煤"}。')
      const given = strList(args, 'given') ?? []
      const chainFile = dataOf<{ chains?: unknown[] }>('modelChains', 'model-chains.json', { chains: [] })
      const chains = Array.isArray(chainFile) ? chainFile : (chainFile.chains ?? [])
      const result = backtrace(formulas as never, target, { maxDepth: num(args, 'maxDepth') ?? 2, given, modelChains: chains as never[] })
      const lines = ['═══ 目标回溯：' + target + ' ═══', '']
      if (result.modelChain !== undefined) {
        lines.push('  ★ 模型链：' + result.modelChain.label)
        lines.push('  ' + result.modelChain.steps.map((s, i) => (i + 1) + '. ' + s.label + '（' + s.op + (s.action !== undefined ? ':' + s.action : '') + (s.kind !== undefined ? ' kind=' + s.kind : '') + '）').join('\n  '))
        lines.push('', '  需你给的参数：' + result.modelChain.needs.join('、'))
        lines.push('', '  可执行：' + result.modelChain.calls.map((c) => JSON.stringify(c)).join(' → '))
        /** 链里引用了公式库里没有的公式时 notes 里有一条 ⚠，渲出来——只留在 value 里没人看得到。 */
        for (const note of result.notes) if (note.startsWith('⚠')) lines.push('', '  ' + note)
      } else if (result.matches.length === 0) lines.push('  ' + result.notes[0])
      else {
        lines.push('  命中公式：' + result.matches.map((m) => m.name).join('、'))
        lines.push('', '  推荐链：' + (result.chain.length > 0 ? result.chain.map((c) => c.name).join(' → ') : '（单公式）'))
        if (result.missing.length > 0) lines.push('', '  需你给的参数：' + result.missing.map((m) => m.formula + '.' + m.param + (m.desc !== '' ? '（' + m.desc + '）' : '')).join('、'))
        lines.push('', '  可执行：' + result.calls.map((c) => JSON.stringify(c)).join(' → '))
      }
      return { result: lines.join('\n'), value: result } as never
    }

    case 'astro': {
      const astroBase = rec(args, 'astro')
      if (astroBase === undefined) return runAstro(args as never) as never
      const mergedAstro = { ...astroBase }
      if (mergedAstro['timezoneMinutes'] === undefined && typeof args['timezoneMinutes'] === 'number') mergedAstro['timezoneMinutes'] = args['timezoneMinutes']
      return runAstro(mergedAstro as never) as never
    }

    case 'document':
      return runDocument((args['document'] ?? args) as never) as never

    case 'impact': {
      /** 影响面分析：老的独立 operation，v3 里以 derivation:impact 子命令实现。 */
      const target = typeof args['traceTarget'] === 'string' ? args['traceTarget'] : (typeof args['node'] === 'string' ? args['node'] : '')
      if (target === '') {
        throw new CalcError('missing_params', 'impact 需要 traceTarget（要查影响的量）', '例如 {operation:"impact", traceTarget:"建筑高度上限"}。')
      }
      const inherit = withInheritedWorld(args)
      return withNotice(runDerivation({ derivation: 'impact', traceTarget: target, ...(inherit.args['world'] !== undefined ? { world: inherit.args['world'] } : {}) }, worldDeps()), inherit.note)
    }

    case 'bodies': {
      const bodies = dataOf<Array<Record<string, unknown>>>('bodies', 'bodies.json', [])
      const taxonomy = dataOf<Array<Record<string, unknown>>>('taxonomy', 'body-taxonomy.json', [])
      return runBodies(args as never, { bodies: bodies as never, taxonomy: taxonomy as never })
    }

    case 'feasibility': {
      /**
       * 合并：quick:true 走快速判定（原 quick_feasible）。
       * world 没显式给时沿用工作区记住的那份（与 derivation 同一口径）。
       */
      const inherit = withInheritedWorld(args)
      if (bool(inherit.args, 'quick') === true) {
        const input = asRecord(inherit.args['quickFeasible'] ?? inherit.args['feasibility']) ?? {}
        return withNotice(runQuickFeasible({ ...input, world: rec(inherit.args, 'world') }), inherit.note)
      }
      return withNotice(runFeasibility(inherit.args as never), inherit.note)
    }

    case 'quick_feasible': {
      const inherit = withInheritedWorld(args)
      const input = rec(inherit.args, 'quickFeasible') ?? {}
      return withNotice(runQuickFeasible({ ...input, world: rec(inherit.args, 'world') }), inherit.note)
    }

    case 'hierarchy':
      /** hierarchy 一律用对象（顶层 levels 是 topology 的 integer，类型冲突）。 */
      return runHierarchy(rec(args, 'hierarchy') as never)

    case 'world_state': {
      const input = rec(args, 'world_state') ?? {}
      const workspace = typeof input['workspace'] === 'string' && input['workspace'].trim() !== '' ? input['workspace'].trim() : 'default'
      const book = loadStateBook(workspace)
      const outcome = runWorldState(input as never, book)
      saveStateBook(workspace, outcome.book)
      return { result: outcome.result, value: outcome.value, ...(outcome.notice !== undefined ? { notice: outcome.notice } : {}) }
    }

    case 'chain':
      return runChain(rec(args, 'chain') as never)

    case 'threshold':
      return classifyThreshold(rec(args, 'threshold') as never)

    case 'scaling':
      return judgeScaling(rec(args, 'scaling') as never)

    case 'anchor':
      return lookupAnchor(rec(args, 'anchor') as never)

    case 'extract_numbers':
      return runExtractNumbers(typeof args['text'] === 'string' ? args['text'] : '', {
        ...(bool(args, 'keepNoise') === true ? { keepNoise: true } : {}),
        ...(typeof args['limit'] === 'number' ? { limit: args['limit'] } : {}),
      })

    case 'units_audit': {
      const units = dataOf<Array<Record<string, unknown>>>('units', 'units.json', [])
      const all = (units as unknown as { ALL_UNITS?: unknown[] }).ALL_UNITS ?? units
      return runUnitsAudit({ claims: args['claims'] as never, text: args['text'] as never }, all as never)
    }

    case 'timeline_check':
      return runTimelineCheck({ events: args['events'] as never, maxSpan: args['maxSpan'] as never, overlapAllowed: bool(args, 'overlapAllowed') === true })

    // ── 数值计算（features/numeric）──
    case 'random': {
      const traitsRaw = rec(args, 'randomTraits')
      return toOutcome(runRandom({
        randomSeed: typeof args['randomSeed'] === 'string' ? args['randomSeed'] : undefined,
        count: typeof args['count'] === 'number' ? args['count'] : undefined,
        min: typeof args['min'] === 'number' ? args['min'] : undefined,
        max: typeof args['max'] === 'number' ? args['max'] : undefined,
        integer: bool(args, 'integer') === true,
        randomActors: Array.isArray(args['randomActors']) ? (args['randomActors'] as string[]) : undefined,
        randomTraits: traitsRaw as never,
        algorithm: args['algorithm'] === 'lcg' ? 'lcg' : undefined,
      }))
    }

    case 'evaluate': {
      /**
       * 变量注入与精度：
       * - variables 交给 engine.evaluate 的 scope（已支持）；
       * - precision 是引擎级（BigNumber 固定 64），按调用改不了——
       *   显式给了就提示一句，不再回退老入口。
       */
      /**
       * 变量作用域：调用参数优先，其次工作区变量（若该工作区开了 useWorkspaceVariables）。
       * 修复 2026-11-25 反馈 P0：此前只读 variables，工作区变量存了也算不出。
       */
      const callerScope = rec(args, 'variables') ?? {}
      let workspaceScope: Record<string, number> = {}
      try {
        /**
         * 每次 evaluate 都会读一次工作区（大多数工作区其实是空的）。
         *
         * 原实现每次都 `existsSync` + 可能 `readFileSync` + `JSON.parse`，
         * 实测单次 21.6us，cpu-prof 里 `existsSync` 占 dispatchNew 自耗时的
         * 19.68%。现在 `loadWorkspaceFile` 自己带进程内缓存（见
         * src/io/workspace-store.ts），这里保持原有语义不变——
         * 谁写了工作区谁负责让缓存失效。
         */
        const wsName = typeof args['workspace'] === 'string' && (args['workspace'] as string).trim() !== '' ? (args['workspace'] as string).trim() : currentWorkspace()
        const ws = loadWorkspaceFile(wsName)
        if (ws.useWorkspaceVariables === true && ws.variables !== undefined) workspaceScope = ws.variables
      } catch {
        /* 工作区读不到就当没有 */
      }
      const scope = { ...workspaceScope, ...callerScope }
      const options = {
        terse: bool(args, 'terse') === true,
        displayPrecision: displayPrecisionOf(args),
        ...(typeof args['precision'] === 'number' ? { precision: args['precision'] } : {}),
      } as never
      const precisionNotice =
        typeof args['precision'] === 'number' && Math.round(args['precision']) !== 64
          ? '计算精度固定为 64 位有效数字（BigNumber 引擎级），本次的 precision=' + args['precision'] + ' 未改变引擎精度；显示位数请用 displayPrecision。'
          : undefined
      if (Array.isArray(args['expressions'])) {
        const batch = evaluateBatch(buildEngine(), args['expressions'] as never, options, scope as never)
        return toOutcome({ ...batch, ...(precisionNotice !== undefined ? { notice: precisionNotice } : {}) })
      }
      const expression = typeof args['expression'] === 'string' ? args['expression'] : ''
      /**
       * 空表达式必须报错（R51）：以前返回 ok:true + result:"undefined"，
       * 调用方 `if (r.ok)` 会把假成功当成功。
       */
      if (expression.trim() === '') {
        throw new CalcError('missing_params', '表达式为空', '要算什么就写出来，例如 {expression:"1/3"}；批量用 expressions:[…]。')
      }
      let single
      try {
        single = evaluateOne(buildEngine(), expression, options, scope as never)
      } catch (error) {
        /** 统一单位管道（现代↔现代走 UCUM，非现代先桥接）。 */
        const pipeline = tryUnitPipeline(expression)
        if (pipeline !== null && pipeline.ok && pipeline.value !== null) {
          return toOutcome({ result: pipeline.text, value: pipeline.value, ok: true, notice: '单位管道：' + pipeline.message + '（' + pipeline.steps.join('；') + '）' })
        }
        throw error
      }
      return toOutcome({
        ...single,
        ...(single.notice !== undefined && precisionNotice !== undefined ? { notice: single.notice + ' ' + precisionNotice } : single.notice !== undefined ? { notice: single.notice } : precisionNotice !== undefined ? { notice: precisionNotice } : {}),
      })
    }

    case 'solve':
    case 'derivative':
    case 'integral':
    case 'simplify':
    case 'expand':
    case 'roots': {
      const expression = typeof args['expression'] === 'string' ? args['expression'] : ''
      const variable = typeof args['variable'] === 'string' ? args['variable'] : 'x'
      if (operation === 'solve') return toOutcome(solveEquation(buildEngine(), expression))
      if (operation === 'roots') return toOutcome(findRoots(buildEngine(), expression, variable))
      const from = typeof args['from'] === 'number' ? args['from'] : undefined
      const to = typeof args['to'] === 'number' ? args['to'] : undefined
      return toOutcome(symbolicOperation(operation as 'derivative' | 'integral' | 'simplify' | 'expand', expression, variable, from, to))
    }

    case 'matrix':
      return toOutcome(matrixProfile(buildEngine(), args['matrix'], displayPrecisionOf(args)))

    case 'eigen': {
      /**
       * 两种写法都收：matrix 直接给方阵，或按 help 教的 expression:"eigen([[...]])"。
       * 以前只读 matrix —— 照 help 写会拿 undefined 进去，崩在内部 JSON.stringify(undefined).slice。
       */
      const eigenMatrix = args['matrix'] ?? matrixFromExpression(args['expression'])
      if (eigenMatrix === undefined) {
        throw new CalcError('missing_params', 'eigen 需要方阵 matrix', '例如 {operation:"eigen", matrix:[[2,0],[0,3]]}。')
      }
      return toOutcome(eigenValues(buildEngine(), eigenMatrix))
    }

    case 'system':
      /**
       * 两种写法：
       * - `matrix` + `vector`：矩阵形式（原始用法）；
       * - `equations`（字符串数组）：直接写方程，转给 solve（R49 实测：以前会被静默忽略→崩）。
       */
      if (Array.isArray(args['equations']) && args['matrix'] === undefined) {
        const equations = (args['equations'] as unknown[]).map(String).join(',')
        return dispatchNew('solve', { expression: equations }) as never
      }
      if (args['matrix'] === undefined) {
        throw new CalcError(
          'missing_params',
          'system 需要 matrix + vector（矩阵形式）或 equations（方程数组）',
          '例如 {system:{matrix:[[1,1],[1,-1]], vector:[3,1]}} 或 {system:{equations:["x+y=3","x-y=1"]}}。',
        )
      }
      return toOutcome(solveLinearSystem(buildEngine(), args['matrix'], args['vector']))

    case 'stats':
      /** dataY 是 regression 的参数；stats 收了会静默忽略（T7-N3）。 */
      if (args['dataY'] !== undefined) {
        throw new CalcError('unknown_argument', 'stats 不收 dataY——它是 regression 的参数（data 与 dataY 配对）', '要算两条序列的关系请用 {operation:"regression", data, dataY, degree}。')
      }
      return toOutcome(describe(args['data']))

    case 'dist':
      if (typeof args['distribution'] !== 'string') {
        throw new CalcError('missing_params', 'dist 需要 distribution（分布名）', '可用：normal / binomial / poisson / exponential / chisquare / t / normalinv / quantile。')
      }
      if (typeof args['x'] !== 'number' || !Number.isFinite(args['x'])) {
        throw new CalcError('missing_params', 'dist 需要 x（求值点）', '例如 {operation:"dist", distribution:"normal", params:[0,1], x:0}。')
      }
      /** `data` 只有 `quantile` 用（经验分位数的数据来源），其余分布拿到它会报错。 */
      return toOutcome(distribution(args['distribution'], args['params'], args['x'], displayPrecisionOf(args), args['data']))

    case 'regression':
      return toOutcome(regression(args['data'], args['dataY'], typeof args['degree'] === 'number' ? args['degree'] : 1))

    case 'ode': {
      const initial = rec(args, 'initial')
      if (initial === undefined) {
        throw new CalcError('missing_params', 'ode 需要 initial（状态初值）', '例如 {operation:"ode", expression:"dy/dt = -y", initial:{y:1}, from:0, to:1}。')
      }
      return toOutcome(
        solveOde(
          buildEngine(),
          typeof args['expression'] === 'string' ? args['expression'] : '',
          initial as Record<string, number>,
          typeof args['from'] === 'number' ? args['from'] : 0,
          typeof args['to'] === 'number' ? args['to'] : 1,
          typeof args['steps'] === 'number' ? args['steps'] : 1000,
          typeof args['samples'] === 'number' ? args['samples'] : 24,
          Array.isArray(args['at']) ? (args['at'] as number[]) : undefined,
        ),
      )
    }

    case 'recurrence': {
      const initial = rec(args, 'initial')
      if (initial === undefined) {
        throw new CalcError('missing_params', 'recurrence 需要 initial（初值）', '例如 {operation:"recurrence", recurrence:"P*1.02", initial:{P:100}, periods:10}。')
      }
      if (typeof args['recurrence'] !== 'string' || args['recurrence'].trim() === '') {
        throw new CalcError('missing_params', 'recurrence 需要递推式', '例如 {operation:"recurrence", recurrence:"P*1.02", initial:{P:100}, periods:10}。')
      }
      return toOutcome(solveRecurrence(buildEngine(), args['recurrence'], initial as Record<string, number>, typeof args['periods'] === 'number' ? args['periods'] : 12))
    }

    case 'units': {
      let from = typeof args['unitFrom'] === 'string' ? args['unitFrom'] : ''
      let to = typeof args['unitTo'] === 'string' ? args['unitTo'] : ''
      let value = typeof args['unitValue'] === 'number' ? args['unitValue'] : 1
      /**
       * ## unitValue 允许直接写算式
       *
       * 2026-12-01 采集报告实测：换算球体积时把 πr³/3 的算式填进 unitValue，
       * 旧实现只认 number → 静默用默认值 1，差三个数量级还不报错。
       * 求不出数值就明说，不要退回 1。
       */
      if (typeof args['unitValue'] === 'string' && args['unitValue'].trim() !== '') {
        const literal = args['unitValue'].trim()
        let computed: number | null = null
        try {
          const result = Number(buildEngine().evaluate(literal))
          if (Number.isFinite(result)) computed = result
        } catch {
          computed = null
        }
        if (computed === null) {
          throw new CalcError(
            'invalid_argument',
            'unitValue 的算式「' + literal + '」求不出一个数',
            'unitValue 可以写数字或纯数值算式（如 3.14159*1000^3/3）；带单位的量请放进 unitFrom。',
          )
        }
        value = computed
      }
      /**
       * 自然写法兜底：`expression:"1 tce to GJ"` 也算换算请求。
       *
       * 只认 unitFrom/unitTo 时，这种写法会掉进下面的「概览」分支，
       * 回一坨单位目录——看着像结果，其实什么都没算。
       */
      if (from === '' && typeof args['expression'] === 'string') {
        const phrase = parseConversionPhrase(args['expression'])
        if (phrase !== null) {
          from = phrase.from
          to = phrase.to
          if (args['unitValue'] === undefined) value = phrase.value
        }
      }
      /** 不带参数 → 单位族概览（help 承诺过；此前报错）。 */
      if (from === '') {
        const data = dataOf<{ ALL_UNITS?: Array<Record<string, unknown>> }>('units', 'units.json', { ALL_UNITS: [] })
        const all = data.ALL_UNITS ?? []
        const families = new Map<string, string[]>()
        for (const unit of all) {
          const dimension = String(unit['dimension'] ?? 'unknown')
          if (!families.has(dimension)) families.set(dimension, [])
          families.get(dimension)!.push(String(unit['name'] ?? ''))
        }
        const sorted = [...families.entries()].sort((a, b) => b[1].length - a[1].length)
        const lines = ['═══ 单位族概览（' + all.length + ' 条）═══', '']
        for (const [dimension, names] of sorted.slice(0, 24)) {
          lines.push('  ' + dimension.padEnd(18) + String(names.length).padEnd(6) + names.slice(0, 6).join(' / ') + (names.length > 6 ? ' …' : ''))
        }
        lines.push('', '  ★ 换算：unitValue + unitFrom + unitTo；只给 unitFrom（不给 unitTo）→ 看该单位信息。')
        /**
         * expression 里显然在问一个数（写了东西却没解析出换算对）时，必须说清楚
         * 「目录不是结果」，否则调用方会把单位清单误当换算答案。
         */
        const literal = typeof args['expression'] === 'string' ? args['expression'].trim() : ''
        const notice = literal === ''
          ? undefined
          : 'expression「' + literal + '」里没有识别到换算对。换算请写 `<数值> <源单位> to <目标单位>`（如 `1 tce to GJ`），或直接给 unitFrom + unitTo。下面的单位族概览不是换算结果。'
        return { result: lines.join('\n'), notice, value: { families: sorted.map(([dimension, names]) => ({ dimension, count: names.length, examples: names.slice(0, 6) })) } } as never
      }
      if (to === '') return toOutcome(describeUnit(buildEngine(), from))
      return toOutcome(convertUnits(buildEngine(), value, from, to, bool(args, 'terse') === true, displayPrecisionOf(args)))
    }

    /**
     * 自设单位（`features/numeric/unit-custom-op.ts`）。
     *
     * ## 为什么动作参数叫 `action2`
     *
     * `action` 已被工具层占用为「operation 选择器」——同一个键不能既选操作又选子动作。
     * 所以这里读 `action2`，并把它归一成 opUnitCustom 认识的 `action` 再传下去。
     *
     * ## 为什么增删要重建引擎
     *
     * 自设单位注册在引擎的 UnitTables 里；旧实例里没有新单位，
     * 不重建的话 `5 @维尔 to km` 会报「不认识单位」。
     */
    case 'unit_custom': {
      const sub = typeof args['action2'] === 'string' && args['action2'].trim() !== ''
        ? args['action2'].trim()
        : 'list'
      const outcome = opUnitCustom(buildEngine(), { ...args, action: sub }, { home: resolveDataHome() })
      if (outcome.needsRebuild === true) rebuildEngine()
      return outcome as never
    }

    case 'currency': {
      const file = dataOf<CurrencyFile>('currencies', 'currencies.json', { currencies: [] })
      return toOutcome(runCurrency(file, {
        action: str(args, 'currencyAction'),
        kind: str(args, 'currencyKind'),
        code: str(args, 'currencyCode'),
      }))
    }

    // ── 公式库（features/formulas）──
    case 'formulas': {
      /** 合并：query:"table" 走公式参数表（原 formula-table）。 */
      if (args['query'] === 'table') return dispatchNew('formula-table', args)
      /**
       * 语义去重：query:"dedup" 走库内自查（不检索、不返回公式，只报重复）。
       *
       * 放在 table 之后、entries 之前没有依赖问题——它自己取 entries。
       * 阈值可从 args.threshold 覆盖（0~1），非数字时用默认 0.92。
       */
      if (args['query'] === 'dedup') {
        const rawThreshold = args['dedupThreshold']
        const dedupThreshold = typeof rawThreshold === 'number' && rawThreshold > 0 && rawThreshold <= 1
          ? rawThreshold
          : undefined
        /**
         * 限定范围（dedupIds）：只在这些 id 之间比较。
         *
         * 参数名不叫 ids/threshold——这两个名字在 tool.ts 里已被别的 operation 占用
         * （threshold 是阈值判断的对象参数），复用会让调用方传 0.88 直接报类型错。
         */
        const rawIds = args['dedupIds']
        const dedupIds = Array.isArray(rawIds)
          ? rawIds.filter((x): x is string => typeof x === 'string' && x.length > 0)
          : null
        const dedupEntries = formulaEntries()
        const nameById = new Map<string, string>()
        for (const entry of dedupEntries) nameById.set(entry.id, entry.name)
        return runDedup(dedupEntries, dedupThreshold, dedupIds).then((report) => toOutcome({
          result: renderDedup(report, (id) => nameById.get(id) ?? id),
          value: report,
        })) as never
      }
      const entries = formulaEntries()
      /**
       * 批量公式：逐条调用（一条失败不影响其它条）。
       *
       * 旧实现在批量里**吞掉未知 key 的警告**（T4-15）：单条会点名拼错，
       * 批量却静默。这里改为逐条走 callFormula，未知 key 由 evaluateFormula
       * 的校验抛出，只让那一条失败。
       */
      if (Array.isArray(args['formulas'])) {
        const items = args['formulas'] as unknown[]
        const lines: string[] = ['═══ 批量公式（' + items.length + ' 条）═══', '']
        let succeeded = 0
        let failed = 0
        for (const raw of items) {
          const item = typeof raw === 'string' ? { formula: raw } : (asRecord(raw) ?? {})
          const idText = typeof item['formula'] === 'string' ? item['formula'] : ''
          const label = typeof item['label'] === 'string' && item['label'] !== '' ? item['label'] : idText
          const overrides = asRecord(item['overrides']) ?? asRecord(item['params']) ?? {}
          try {
            const call = callFormula(entries, idText, buildEngine(), overrides, relations(), { displayPrecision: displayPrecisionOf(args), terse: true })
            succeeded += 1
            lines.push('  ✓ ' + label + ' = ' + call.result)
          } catch (error) {
            failed += 1
            const type = error !== null && typeof error === 'object' && typeof (error as { type?: unknown }).type === 'string' ? (error as { type: string }).type : 'error'
            const message = error instanceof Error ? error.message : String(error)
            lines.push('  ✗ ' + label + '（' + type + '）：' + message)
          }
        }
        lines.push('', '成功 ' + succeeded + '，失败 ' + failed)
        return {
          result: lines.join('\n'),
          value: { total: items.length, succeeded, failed },
          ...(failed > 0 ? { notice: '有 ' + failed + ' 条失败——逐条看上面的 ✗' } : {}),
        }
      }
      const query = typeof args['query'] === 'string' ? args['query'].trim() : ''
      /** 公式-链结构图：query="graph" 或 formulaGraph:true；焦点用 formulaFocus。 */
      /**
       * 链数值传导：query="chain" + formulaFocus=链 id。
       *
       * 只走 systems.json 里显式声明的 inputs 映射；缺初始参数会列出来。
       */
      if (query === 'chain') {
        const chainId = typeof args['formulaFocus'] === 'string' ? args['formulaFocus'] : (typeof args['traceTarget'] === 'string' ? args['traceTarget'] : '')
        if (chainId === '') throw new CalcError('missing_params', 'chain 需要 formulaFocus（链 id，如 sys-material）', '可查：' + formulaSystems().map((item) => item.id).join('、'))
        if (args['initial'] !== undefined && rec(args, 'initial') === undefined) {
          throw new CalcError('invalid_argument', 'initial 必须是对象 {参数名: 数值}', '例如 initial:{b:0.2, h:0.4}。')
        }
        const initialRaw = rec(args, 'initial') ?? rec(args, 'params') ?? {}
        const badInitial = Object.entries(initialRaw).filter(([, value]) => typeof value !== 'number' || !Number.isFinite(value))
        if (badInitial.length > 0) {
          throw new CalcError('invalid_argument', 'initial 的值必须是有限数：' + badInitial.slice(0, 3).map(([key]) => key).join('、'), '字符串「abc」这类值不会被当成数字；改成数值。')
        }
        return toOutcome(runChainNumeric(formulaEntries(), formulaSystems() as never, chainId, buildEngine(), initialRaw as never, relations(), (rec(args, 'crossValues') ?? {}) as never))
      }

      /** 相邻公式：query="neighbors" + formulaFocus / formula。 */
      if (query === 'neighbors' || bool(args, 'neighbors') === true) {
        const focus = typeof args['formulaFocus'] === 'string' ? args['formulaFocus'] : (typeof args['formula'] === 'string' ? args['formula'] : '')
        if (focus === '') {
          throw new CalcError('missing_params', 'neighbors 需要 formulaFocus（公式 id）', '例如 {operation:"formulas", query:"neighbors", formulaFocus:"ideal_gas"}。')
        }
        const entry = formulaEntries().find((item) => item.id === focus || item.name === focus)
        if (entry === undefined) throw new CalcError('unknown_formula', '没有 id 为 "' + focus + '" 的公式', '用 formulas query 查可用的公式 id。')
        const hits = relations().neighbors(entry.id, 10)
        const lines: string[] = ['═══ 与 ' + entry.id + '（' + entry.name + '）相邻的公式 ═══', '', '  通过共用参数、共用常数与共性建立联系：', '']
        for (const hit of hits) {
          lines.push('  ' + hit.id.padEnd(28) + hit.name + '（' + hit.score + ' 分）')
          lines.push('    ' + relationReason(hit))
        }
        if (hits.length === 0) lines.push('  （没有相邻公式——它用的是独有参数，且没有同标签的节）')
        return {
          result: lines.join('\n'),
          value: { focus: entry.id, neighbors: hits },
        }
      }
      /** 公式网：query="web"（无 focus 给统计；focus=常数名或公式 id 给上下游树）。 */
      if (query === 'web') {
        const webData = dataOf<FormulaWeb>('formulaWeb', 'formula-web.json', { constants: [], constantEdges: [], formulaEdges: [] })
        const focus = typeof args['formulaFocus'] === 'string' ? args['formulaFocus'] : undefined
        const depth = typeof args['webDepth'] === 'number' ? args['webDepth'] : undefined
        const rawDirection = args['webDirection']
        const direction = rawDirection === 'up' || rawDirection === 'both' ? rawDirection : 'down'
        const limit = typeof args['webLimit'] === 'number' ? args['webLimit'] : undefined
        try {
          return toOutcome(runFormulaWeb(webData, formulaEntries().map((item) => ({ id: item.id, name: item.name })), { focus, depth, direction, limit }))
        } catch (error) {
          throw new CalcError('unknown_formula', (error as Error).message, '用 formulas query 查公式 id；常数名可查 c、G、h、kB、e_charge 等。')
        }
      }
      if (query === 'graph' || bool(args, 'formulaGraph') === true) {
        const focus = typeof args['formulaFocus'] === 'string' ? args['formulaFocus'] : (typeof args['traceTarget'] === 'string' ? args['traceTarget'] : undefined)
        return toOutcome(runFormulaGraph(entries, formulaSystems(), focus))
      }
      if (query === '') {
        throw new CalcError('missing_params', 'formulas 需要 query（检索词、公式 id、"sys:链id" 或 "graph"/"neighbors"/"chain"）', '例如 {operation:"formulas", query:"克莱伯"}。')
      }
      if (query.startsWith('sys')) {
        /** `sys:material` / `sys-material` / `material` 都指向同一条链。 */
        const base = query.replace(/^sys[:\-]?/, '')
        const system = formulaSystems().find((item) => item.id === query || item.id === base || item.id === 'sys-' + base)
        if (system === undefined) {
          throw new CalcError('unknown_symbol', '没有 id 为 "' + query + '" 的体系链', '可查：' + formulaSystems().map((item) => item.id).join('、'))
        }
        const initialRaw = rec(args, 'initial') ?? {}
        const initial: Record<string, number> = {}
        for (const [key, value] of Object.entries(initialRaw)) {
          if (typeof value === 'number' && Number.isFinite(value)) initial[key] = value
        }
        return toOutcome(evaluateSystem(buildEngine(), entries, system, initial, displayPrecisionOf(args)))
      }
      /**
       * ★ 检索现在是异步的（要等语义编码），而 dispatchNew 是同步签名。
       *
       * 沿用 kernel 分支的既有约定（见 :1036 与 :929-931 的注释）：
       * **直接返回 Promise**，由 tool.ts 的 `await Promise.resolve(...)` 承接。
       * 这里不加 await（同步函数里不合法），也不用 as never 掩盖类型——
       * DispatchOutcome 已声明可返回 Promise。
       */
      return queryFormulas(entries, query, typeof args['limit'] === 'number' ? args['limit'] : 8).then(toOutcome) as never
    }

    case 'formula': {
      const id = typeof args['formula'] === 'string' ? args['formula'] : ''
      if (id === '') {
        throw new CalcError('missing_params', 'formula 需要 formula（公式 id 或名称）', '例如 {operation:"formula", formula:"ideal_gas", params:{n:1,T:300}}；用 formulas query 查可用的公式。')
      }
      /** params 传成数组/字符串时会被 asRecord 丢掉，报「缺参」会误导。 */
      if (args['params'] !== undefined && rec(args, 'params') === undefined && rec(args, 'overrides') === undefined) {
        throw new CalcError('invalid_argument', 'params 必须是对象（{参数名: 数值}）', '例如 params:{m:2, v:3}；收到 ' + (Array.isArray(args['params']) ? '数组' : typeof args['params']) + '。')
      }
      /** 反解：{formula:"ideal_strength", solveFor:"sigma", targetValue:1e8, params:{E:...}} */
      if (typeof args['solveFor'] === 'string' && args['solveFor'].trim() !== '') {
        const rangeRaw = rec(args, 'solveRange')
        const range = rangeRaw !== undefined && typeof rangeRaw['min'] === 'number' && typeof rangeRaw['max'] === 'number' ? { min: rangeRaw['min'] as number, max: rangeRaw['max'] as number } : undefined
        const paramsRaw = rec(args, 'params')
        const params: Record<string, number> = {}
        for (const [key, value] of Object.entries(paramsRaw ?? {})) if (typeof value === 'number' && Number.isFinite(value)) params[key] = value
        return toOutcome(
          solveFor(
            {
              formulaId: id,
              target: args['solveFor'].trim(),
              value: typeof args['targetValue'] === 'number' ? args['targetValue'] : Number.NaN,
              params,
              ...(range !== undefined ? { range } : {}),
            },
            formulaEntries(),
          ),
        )
      }
      const entry = findFormula(formulaEntries(), id)
      if (entry === undefined) {
        const candidates = formulaCandidates(formulaEntries(), id)
        throw new CalcError('unknown_formula', '没有 id、名称或别名为 "' + id + '" 的公式', candidates.length > 0 ? '相近公式：' + candidates.map((item) => item.id + '（' + item.name + '）').join('、') + '；或用 formulas query 查可用的公式 id。' : '用 formulas query 查可用的公式 id。')
      }
      /**
       * 走「公式即函数」：参数契约 + 相邻公式。
       *
       * params 与 overrides 等价（老调用方写 overrides，新调用方写 params）。
       */
      const values = rec(args, 'params') ?? rec(args, 'overrides') ?? {}
      const call = callFormula(formulaEntries(), id, buildEngine(), values, relations(), {
        displayPrecision: displayPrecisionOf(args),
        terse: bool(args, 'terse') === true,
      })
      const neighborLine = call.neighbors.length > 0 ? '相邻公式：' + call.neighbors.slice(0, 4).map((hit) => hit.id + '（' + hit.reason + '）').join('；') : ''
      /** 公式网上下文：调用时顺带给上下游（可用 webContext:false 关掉）。 */
      let web: ReturnType<typeof webContextOf> | undefined
      if (bool(args, 'webContext') !== false) {
        const webData = dataOf<FormulaWeb>('formulaWeb', 'formula-web.json', { constants: [], constantEdges: [], formulaEdges: [] })
        if (webData.formulaEdges.length > 0) web = webContextOf(webData, formulaEntries(), entry.id)
      }
      const webLine = web !== undefined ? webContextSummary(web) : ''
      const baseValue = call.value !== null && typeof call.value === 'object' ? (call.value as Record<string, unknown>) : { value: call.value }
      return {
        result: call.result,
        value: { ...baseValue, neighbors: call.neighbors, ...(call.parts !== undefined ? { parts: call.parts } : {}), ...(web !== undefined ? { web } : {}) },
        ...((call.notice !== undefined || neighborLine !== '' || webLine !== '') ? { notice: [call.notice, neighborLine, webLine].filter((line) => line !== undefined && line !== '').join('\n') } : {}),
      }
    }

    // ── 对账图谱（features/graph）──
    case 'dependency':
      return toOutcome(analyzeDependency(args['dependency'] as never, typeof args['traceTarget'] === 'string' ? args['traceTarget'] : undefined, args['direction'] === 'upstream' ? 'upstream' : 'downstream'))

    case 'ledger':
      return toOutcome(checkLedger(args['ledger'] as never))

    case 'consistency':
      return toOutcome(checkConsistency(args['consistency'] as never))

    case 'compare':
      return toOutcome(comparePlans(args['compare'] as never))

    case 'interval':
      return toOutcome(intervalOperation(args['interval'] as never))

    // ── 历史包袱较轻的五个 op（第 8 步最后一批）──
    case 'constants':
      return runConstants({ constants: args['constants'] as never, preview: bool(args, 'preview') === true, workspace: typeof args['workspace'] === 'string' ? args['workspace'] : undefined })

    case 'quantities':
      return runQuantities({ constants: args['constants'] as never, constantName: typeof args['constantName'] === 'string' ? args['constantName'] : undefined })

    case 'balance':
      return runBalance(args['balance'] ?? args['items'])

    case 'custom':
      return runCustom({
        customAction: typeof args['customAction'] === 'string' ? args['customAction'] : undefined,
        customConstant: args['customConstant'],
        customConstantName: typeof args['customConstantName'] === 'string' ? args['customConstantName'] : undefined,
        expression: typeof args['expression'] === 'string' ? args['expression'] : undefined,
        expectedDimension: args['expectedDimension'] as never,
        workspace: typeof args['workspace'] === 'string' ? args['workspace'] : undefined,
      })

    case 'formula-table':
      return runFormulaTable(
        {
          tableAction: typeof args['tableAction'] === 'string' ? args['tableAction'] : undefined,
          formulaId: typeof args['formulaId'] === 'string' ? args['formulaId'] : undefined,
          newExpression: typeof args['newExpression'] === 'string' ? args['newExpression'] : undefined,
          newParams: args['newParams'] as never,
          customFormula: args['customFormula'] as never,
          workspace: typeof args['workspace'] === 'string' ? args['workspace'] : undefined,
        },
        formulaEntries() as never,
      )

    case 'workspace':
      return runWorkspace({
        action2: typeof args['action2'] === 'string' ? args['action2'] : undefined,
        workspace: typeof args['workspace'] === 'string' ? args['workspace'] : undefined,
        constants: args['constants'] as never,
        workspaceVariables: args['workspaceVariables'] as never,
        useWorkspaceVariables: bool(args, 'useWorkspaceVariables') === true,
        world: rec(args, 'world'),
        what: typeof args['what'] === 'string' ? args['what'] : undefined,
      })

    case 'help':
      return runHelp(
        dataOf<HelpTopic[]>('help', 'help.json', []),
        typeof args['helpTopic'] === 'string' ? args['helpTopic'] : undefined,
        typeof args['helpQuery'] === 'string' ? args['helpQuery'] : undefined,
      )

    // ── 自动识别：与老入口同规则，但落到新实现 ──
    case 'auto': {
      const expression = typeof args['expression'] === 'string' ? args['expression'].trim() : ''
      if (expression === '' && !Array.isArray(args['matrix']) && !Array.isArray(args['expressions'])) {
        throw new CalcError('missing_params', 'auto 需要 expression（表达式）或 matrix（矩阵）', '例如 {expression:"2+3*4"}；不确定时先调 help 看目录。')
      }
      if (expression !== '' && expression.includes('=') && !expression.includes('>') && !expression.includes('<')) {
        return dispatchNew('solve', args)
      }
      if (Array.isArray(args['matrix'])) return dispatchNew('matrix', args)
      return dispatchNew('evaluate', args)
    }

    default:
      return null
  }
}

/**
 * 参数归一：把「文档/直觉」的写法映射到内部字段。
 *
 * 反馈报告里最集中的痛点不是算错，而是**参数猜不到**：
 * solve 写 equation、ode 写 y0、chain 直接给 stages/raw、impact 写 from/to…
 * 这些别名在入口层统一收，比在 37 个 feature 里各写一遍稳。
 */
function normalizeArgs(raw: Record<string, unknown>): Record<string, unknown> {
  const args: Record<string, unknown> = { ...raw }

  /** solve：equation / equations / expr → expression。 */
  if (args['expression'] === undefined) {
    if (typeof args['equation'] === 'string') args['expression'] = args['equation']
    else if (Array.isArray(args['equations'])) args['expression'] = (args['equations'] as unknown[]).join(',')
    else if (typeof args['expr'] === 'string') args['expression'] = args['expr']
  }

  /** world：嵌套 world 对象合并到顶层（显式顶层优先）。 */
  const worldObject = rec(args, 'world')
  if (worldObject !== undefined) {
    for (const [key, value] of Object.entries(worldObject)) if (args[key] === undefined) args[key] = value
  }

  /** ode / recurrence：initial 允许数字、数组、y0。 */
  if (args['initial'] !== undefined && typeof args['initial'] !== 'object') {
    const expression = typeof args['expression'] === 'string' ? args['expression'] : ''
    /**
     * 从 dy/dt = … 里取状态名；取不到就用 y / P。
     *
     * recurrence 还要再从递推式里找（R49 实测：`recurrence:'a*2', initial:1`
     * 以前硬编码成 P，于是表达式里的 a 没定义 → unknown_symbol）。
     */
    const stateMatch = /d\s*([A-Za-z_][A-Za-z0-9_]*)\s*\/\s*dt/.exec(expression)
    const recurrenceText = str(args, 'recurrence') ?? ''
    const recurrenceSymbol = /[A-Za-z_][A-Za-z0-9_]*/.exec(recurrenceText.replace(/[0-9]+(?:\.[0-9]+)?/g, ''))?.[0]
    const stateName = stateMatch !== null
      ? stateMatch[1]
      : recurrenceText !== ''
        ? (recurrenceSymbol ?? 'P')
        : 'y'
    args['initial'] = Array.isArray(args['initial']) ? { [stateName]: Number((args['initial'] as unknown[])[0]) } : { [stateName]: Number(args['initial']) }
  }
  if (args['initial'] === undefined && args['y0'] !== undefined) {
    args['initial'] = { y: Number(args['y0']) }
  }

  /** chain：顶层 stages/raw 收进 chain 对象。 */
  if (args['chain'] === undefined && (args['stages'] !== undefined || args['raw'] !== undefined)) {
    args['chain'] = { raw: args['raw'], stages: args['stages'] }
  }

  /** impact / trace：from 或 node → traceTarget。 */
  if (args['traceTarget'] === undefined) {
    if (typeof args['from'] === 'string') args['traceTarget'] = args['from']
    else if (typeof args['node'] === 'string') args['traceTarget'] = args['node']
  }

  /**
   * 恒星参数别名（实测记录 R46.2：starType/spectralType/stellarTemp/中文「恒星类型」全部被静默忽略）。
   * 归一到真实字段，避免「猜的写法」变成静默失败。
   */
  if (args['starTemp'] === undefined && args['starClass'] === undefined) {
    const tempAliases = ['stellarTemp', 'star_temp', 'starTemperature', '恒星温度']
    for (const key of tempAliases) {
      const value = args[key]
      if (typeof value === 'number') { args['starTemp'] = value; break }
      if (typeof value === 'string' && /^[0-9]+$/.test(value)) { args['starTemp'] = Number(value); break }
    }
    const classAliases = ['starType', 'spectralType', 'starClassType', '恒星类型', '光谱型']
    for (const key of classAliases) {
      const value = args[key]
      if (typeof value !== 'string' || value.trim() === '') continue
      const trimmed = value.trim()
      /** 纯数字当温度；否则当光谱型（K型 → K5V 由 closestStarClass 兜底）。 */
      if (/^[0-9]+$/.test(trimmed)) args['starTemp'] = Number(trimmed)
      else args['starClass'] = trimmed.replace(/型$/, '').replace(/星$/, '').toUpperCase()
      break
    }
  }

  return args
}

/** 把新实现的 {result,value,notice,ok?} 转成统一返回。 */
/**
 * 从 `eigen([[...]])` 或 `[[...]]` 这类文本里取出矩阵字面量。
 *
 * help 里对 eigen 的示例写的是 expression 形式；dispatch 只读 matrix 时，
 * 照示例写就会把 undefined 送进求值函数（真崩过）。这里把两种写法统一。
 *
 * @param value - 可能是 expression 文本的入参
 * @returns 解析出的矩阵；不像矩阵时返回 undefined
 */
function matrixFromExpression(value: unknown): unknown {
  if (typeof value !== 'string') return undefined
  const text = value.trim()
  const start = text.indexOf('[')
  if (start < 0) return undefined
  let depth = 0
  let end = -1
  for (let i = start; i < text.length; i += 1) {
    if (text[i] === '[') depth += 1
    else if (text[i] === ']') {
      depth -= 1
      if (depth === 0) {
        end = i
        break
      }
    }
  }
  if (end < 0) return undefined
  try {
    return JSON.parse(text.slice(start, end + 1))
  } catch {
    return undefined
  }
}

function toOutcome(outcome: { result: string; value: unknown; notice?: string; ok?: boolean }): DispatchOutcome {
  return {
    result: outcome.result,
    value: outcome.value,
    ...(outcome.notice !== undefined ? { notice: outcome.notice } : {}),
  }
}

/** 显示精度（缺省 8）。 */
function displayPrecisionOf(args: Record<string, unknown>): number {
  return typeof args['displayPrecision'] === 'number' && Number.isFinite(args['displayPrecision']) ? args['displayPrecision'] : 8
}

/** 公式条目（懒加载）。 */
function formulaEntries(): FormulaEntry[] {
  return dataOf<FormulaEntry[]>('formulas', 'formulas.json', [])
}

/** 体系链（懒加载）。 */
function formulaSystems(): FormulaSystem[] {
  return dataOf<FormulaSystem[]>('systems', 'systems.json', [])
}

/** 关系索引（懒建一次）。 */
let relationIndex: RelationIndex | null = null

/**
 * 常数名集合（来自 constants-graph.json），含公式惯用别名。
 *
 * 常数表把玻尔兹曼常数记作 \`kB\`，而公式库里参数名惯写 \`k\`。
 * 不补别名的话，\`k\` 会被当成「共用参数」，关系图上「共用常数」这条边就丢了。
 */
function constantNames(): Set<string> {
  const rows = dataOf<Array<{ name: string }>>('constants', 'constants-graph.json', [])
  const names = new Set(rows.map((row) => row.name))
  names.add('k')
  names.add('mu_0')
  names.add('epsilon_0')
  return names
}

/** 取关系索引。 */
function relations(): RelationIndex {
  if (relationIndex === null) relationIndex = buildRelationIndex(formulaEntries(), constantNames())
  return relationIndex
}

/** 已迁移的 operation 清单（供 help / 测试核对）。 */
export const MIGRATED_OPERATIONS = [
  // 路由与耦合（链接层）
  'route',
  'verify',
  'pipeline',
  'random',
  'currency',
  'unit_custom',
  // 推演与对账（第 6 步）
  'world',
  'derivation',
  'bodies',
  'feasibility',
  'quick_feasible',
  'hierarchy',
  'world_state',
  'chain',
  'threshold',
  'scaling',
  'anchor',
  'extract_numbers',
  'units_audit',
  /** 门面（把 53 个 op 收成 3 个入口）。 */
  'calc',
  'derive',
  'manage',
  'timeline_check',
  // 数值计算（第 3 步）
  'evaluate',
  'solve',
  'derivative',
  'integral',
  'simplify',
  'expand',
  'roots',
  'matrix',
  'eigen',
  'system',
  'stats',
  'dist',
  'regression',
  'ode',
  'recurrence',
  'units',
  // 公式库（第 4 步）
  'formula',
  'formulas',
  // 对账图谱（第 5 步）
  'dependency',
  'ledger',
  'consistency',
  'compare',
  'interval',
  // 收尾批（第 8 步最后 8 个）
  'constants',
  'quantities',
  'balance',
  'custom',
  'formula-table',
  'workspace',
  'help',
  /** 老 operation，v3 以 derivation:impact 实现。 */
  'impact',
  'topology',
  /** 天文历表（astronomy-engine）。 */
  'astro',
  /** 目标驱动回溯（给目标 → 公式链）。 */
  'backtrace',
  /** 历史推演：时间序列 → 纪元划分。 */
  'history',
  /** 冲突/贡赋（Axelrod 贡赋模型）。 */
  'conflict',
  /** 分支推演（两条时间线对照）。 */
  'diverge',
  /** 统一数据层（记录/血缘/统计/导入导出）。 */
  'data',
  /** 线性/整数规划（资源最优配比）。 */
  'optimize',
  /** 系统动力学（存量/流量演化）。 */
  'simulate',
  /** 跨模块对账（同一量两处实现比对）。 */
  'crosscheck',
  /** 完整世界编排（多模块串联）。 */
  'world-build',
  /** 全球地图模拟（地形/河流/矿产/国家，可编辑）。 */
  'world-map',
  /** PDF/文档解析（来自实践文档 _tools 的整合）。 */
  'document',
  /** 本地内核（双体架构）：sympy 符号计算走 Python 进程。 */
  'kernel',
  'auto',
] as const
