/**
 * 公式网：单条公式的上下游上下文（供 formula 调用时附带）。
 *
 * 每条边都带**方向语义**：
 * ```
 *   上游公式「输出量」→ 本公式「参数名」
 *   本公式「输出量」   → 下游公式「参数名」
 * ```
 *
 * @module dsh-math-calculator/features/formulas/web-context
 */

import { markCleanJson } from '../../core/format.js'
import type { FormulaWeb, WebConstantEdge, WebFormula, WebFormulaEdge } from './web.js'

/** 一个相邻节点。 */
export interface WebNeighbor {
  kind: 'constant' | 'formula'
  id: string
  name: string
  /** 本端（或对端）参数名。 */
  param: string
  /** 物理量组（常数边时为 null）。 */
  group?: string
  /** 上游输出量：公式边是输出组名；常数边是常数单位。 */
  output?: string
  /** 常数数值（仅常数）。 */
  value?: number
  /**
   * 是否强边（2026-12-15，§7.4）：公式边里「上游输出量 ↔ 下游参数量名」互相匹配的那条。
   * 常数边恒为 true；弱相关（仅同物理量组相连）为 false，摘要里会标「粗组」。
   */
  strong?: boolean
}

/** 上下游上下文。 */
export interface WebContext {
  focus: string
  /** focus 若为别名，这里是主节点。 */
  canonical: string
  /** 本公式的输出量（取任一出边的组；无出边则缺省）。 */
  output?: string
  upstream: WebNeighbor[]
  downstream: WebNeighbor[]
  /** 该公式参与的链（chain/step/role）。 */
  chains: Array<{ chain: string; name: string; step: number; role: 'upstream' | 'downstream' }>
}

/**
 * 两个量名是否「互相匹配」：相等，或互相包含且长度都不小于 2 字。
 *
 * 这是 §7.4 的强边判据。粗组名（数量/比率/金额/指数）太大，两两相连产生
 * 十几万条无判别力的边；只有当上游公式的**输出量名**与下游公式的**参数量名**
 * 真正对得上时，这条边才算强边。
 *
 * @param a - 上游输出量名
 * @param b - 下游参数量名
 * @returns 是否匹配
 */
function quantityRelates(a: string | undefined, b: string | undefined): boolean {
  if (a === undefined || b === undefined) return false
  if (a === b) return a.length >= 2
  if (a.length >= 2 && b.length >= 2 && (a.includes(b) || b.includes(a))) return true
  return false
}

/**
 * 按公式 id 反查的一张索引表。
 *
 * 公式网有十几万条边，逐条扫一遍是 O(边数)；而每次 `formula` 调用都要取一次上下游，
 * 于是这一处曾经占到该 operation 自耗的 74%。这里把「谁指向我 / 我指向谁」预先分桶，
 * 取上下游就退化成两次哈希查找，与网的大小无关。
 *
 * 名字查找同理：原来在循环里对 `formulas` 做线性 `find`（O(公式数)），现在一次建表。
 */
interface WebIndex {
  /** 常数边：目标公式 id → 指向它的边（保持 formulaEdges 中的原始先后）。 */
  constantsIn: Map<string, WebConstantEdge[]>
  /** 公式边：下游公式 id → 指向它的边。 */
  formulaIn: Map<string, WebFormulaEdge[]>
  /** 公式边：上游公式 id → 从它出发的边。 */
  formulaOut: Map<string, WebFormulaEdge[]>
  /** 常数 id → 数值与单位。 */
  constantInfo: Map<string, { value: number; unit: string }>
  /** 公式 id → 显示名。 */
  nameById: Map<string, string>
}

/**
 * 已建好的索引。
 *
 * 键是公式网对象本身：同一份网只建一次，网对象被替换或回收时索引一并失效。
 * 值里同时记住当次 `formulas` 的引用，公式表换了就重建（名称来自它）。
 */
const INDEX_CACHE = new WeakMap<FormulaWeb, { formulas: WebFormula[]; index: WebIndex }>()

/**
 * 取（或首次创建）公式网的反查索引。
 *
 * @param web - 公式网
 * @param formulas - 公式表（取名称）
 * @returns 反查索引
 */
function indexOf(web: FormulaWeb, formulas: WebFormula[]): WebIndex {
  const cached = INDEX_CACHE.get(web)
  if (cached !== undefined && cached.formulas === formulas) return cached.index
  const constantsIn = new Map<string, WebConstantEdge[]>()
  for (const edge of web.constantEdges ?? []) {
    const bucket = constantsIn.get(edge[1])
    if (bucket === undefined) constantsIn.set(edge[1], [edge])
    else bucket.push(edge)
  }
  const formulaIn = new Map<string, WebFormulaEdge[]>()
  const formulaOut = new Map<string, WebFormulaEdge[]>()
  for (const edge of web.formulaEdges ?? []) {
    const into = formulaIn.get(edge[1])
    if (into === undefined) formulaIn.set(edge[1], [edge])
    else into.push(edge)
    const from = formulaOut.get(edge[0])
    if (from === undefined) formulaOut.set(edge[0], [edge])
    else from.push(edge)
  }
  const nameById = new Map<string, string>()
  for (const item of formulas) nameById.set(item.id, item.name)
  const index: WebIndex = {
    constantsIn,
    formulaIn,
    formulaOut,
    constantInfo: new Map(web.constants.map((item) => [item[0], { value: item[1], unit: item[2] }])),
    nameById,
  }
  INDEX_CACHE.set(web, { formulas, index })
  return index
}

/**
 * 已构造好的上下文缓存。
 *
 * ## 为什么可以缓存整份结果
 *
 * 一条公式的上下游**只由公式网和它自己的 id 决定**，与调用时传的参数无关
 * （params 只影响数值，不影响谁连向谁）。而它是纯读取、构造一次要遍历几百条边、
 * 产出几百个对象——实测一条「上游 133 / 下游 120」的公式，光是造这些对象就占了
 * 该 operation 自耗的 17%。
 *
 * 缓存值**深冻结**后再共享：调用方拿到的是同一份对象，任何写入都会当场抛错而不是
 * 悄悄污染下一次调用的结果。出口还会经 `toJsonValue` 深拷贝一遍，所以正常消费不受影响。
 */
const CONTEXT_CACHE = new WeakMap<FormulaWeb, { formulas: WebFormula[]; byId: Map<string, WebContext> }>()

/**
 * 冻结一份上下文（含嵌套的邻节点与链）。
 *
 * @param context - 刚构造的上下文
 * @returns 同一个对象，已深冻结
 */
function freezeContext(context: WebContext): WebContext {
  for (const item of context.upstream) Object.freeze(item)
  for (const item of context.downstream) Object.freeze(item)
  for (const item of context.chains) Object.freeze(item)
  Object.freeze(context.upstream)
  Object.freeze(context.downstream)
  Object.freeze(context.chains)
  Object.freeze(context)
  /**
   * 登记为「纯 JSON + 深冻结」：出口的 `toJsonValue` 见到它就复用引用。
   *
   * 这一棵树可以是几千个节点（全库平均每个公式 280 个邻节点，最多的 2144 个），
   * 而它按公式缓存、内容永不变化——每次调用深拷贝一遍曾占 formula 自耗的 60%。
   * 上面的深冻结是复用的前提：任何人想就地改写都会立刻抛错。
   */
  markCleanJson(context)
  return context
}

/**
 * 取一条公式的上下游。
 *
 * 输出顺序与逐条扫边时一致：上游按常数边、公式边的原始先后，下游按公式边的原始先后。
 * 结果按 (公式网, id) 缓存并深冻结，见 {@link CONTEXT_CACHE}。
 *
 * @param web - 公式网
 * @param formulas - 公式表（取名称）
 * @param id - 公式 id（可以是别名）
 * @returns 上下游（已去重，带输出量）
 */
export function webContextOf(web: FormulaWeb, formulas: WebFormula[], id: string): WebContext {
  let cached = CONTEXT_CACHE.get(web)
  if (cached === undefined || cached.formulas !== formulas) {
    cached = { formulas, byId: new Map<string, WebContext>() }
    CONTEXT_CACHE.set(web, cached)
  }
  const byId = cached.byId
  const hit = byId.get(id)
  if (hit !== undefined) return hit
  const built = freezeContext(buildContext(web, formulas, id))
  byId.set(id, built)
  return built
}

/**
 * 真正构造一条公式的上下游（不带缓存）。
 *
 * @param web - 公式网
 * @param formulas - 公式表（取名称）
 * @param id - 公式 id（可以是别名）
 * @returns 新建的上下文
 */
function buildContext(web: FormulaWeb, formulas: WebFormula[], id: string): WebContext {
  const aliases = web.aliases ?? {}
  const canonical = aliases[id] ?? id
  const index = indexOf(web, formulas)
  const nameOf = (value: string): string => index.nameById.get(value) ?? value
  let upstream: WebNeighbor[] = []
  let downstream: WebNeighbor[] = []
  const seen = new Set<string>()
  let output: string | undefined

  /**
   * 公式的量名索引：`output` 是公式输出量名，`quantityOf(param)` 取某参数量名。
   *
   * 强边判据要用它——公式表（`formulaEntries()`）里带 `output` 与每个参数的
   * `quantity`，而公式网只存粗组名。两者结合才能区分「真上下游」与「同组噪音」。
   */
  const quantityOfById = new Map<string, (param: string) => string | undefined>()
  for (const item of formulas) {
    const params = (item as { params?: Record<string, { quantity?: string }> }).params
    quantityOfById.set(item.id, (param: string) => params?.[param]?.quantity ?? undefined)
  }
  const outputOf = (formulaId: string): string | undefined =>
    (formulas.find((item) => item.id === formulaId) as { output?: string } | undefined)?.output
  /** 一条公式边是否为强边：上游输出量名 ↔ 下游参数量名。 */
  const isStrong = (fromId: string, toId: string, param: string): boolean =>
    quantityRelates(outputOf(fromId), quantityOfById.get(toId)?.(param))

  for (const edge of index.constantsIn.get(canonical) ?? []) {
    const key = 'constant>' + edge[0] + '>' + edge[2]
    if (seen.has(key)) continue
    seen.add(key)
    const info = index.constantInfo.get(edge[0])
    upstream.push({ kind: 'constant', id: edge[0], name: edge[0], param: edge[2], output: info?.unit, value: info?.value, strong: true })
  }
  for (const edge of index.formulaIn.get(canonical) ?? []) {
    const key = 'formula>' + edge[0] + '>' + edge[2]
    if (!seen.has(key)) {
      seen.add(key)
      upstream.push({ kind: 'formula', id: edge[0], name: nameOf(edge[0]), param: edge[2], group: edge[3], output: edge[3], strong: isStrong(edge[0], canonical, edge[2]) })
    }
  }
  for (const edge of index.formulaOut.get(canonical) ?? []) {
    output = output ?? edge[3]
    const key = 'out>' + edge[1] + '>' + edge[2]
    if (!seen.has(key)) {
      seen.add(key)
      downstream.push({ kind: 'formula', id: edge[1], name: nameOf(edge[1]), param: edge[2], group: edge[3], output: edge[3], strong: isStrong(canonical, edge[1], edge[2]) })
    }
  }

  /**
   * 强边优先排序（§7.4）：上游保留常数在前，公式边按强边在前；下游按强边在前。
   *
   * `sort` 是稳定排序，同档内保持公式网的原始先后，不影响既有去重与字段。
   * 弱相关边**不删**（r65 等守护要求下游非空，剪断会挂），只靠排序与摘要标注降噪。
   */
  const strongFirst = (items: WebNeighbor[]): WebNeighbor[] => {
    const constants = items.filter((item) => item.kind === 'constant')
    const formulasSorted = items.filter((item) => item.kind === 'formula').sort((a, b) => (b.strong === true ? 1 : 0) - (a.strong === true ? 1 : 0))
    return [...constants, ...formulasSorted]
  }
  upstream = strongFirst(upstream)
  downstream = strongFirst(downstream)
  const chains = (web.chainIndex?.[canonical] ?? []).map((item) => ({ ...item, name: web.chainNames?.[item.chain] ?? item.chain }))
  return { focus: id, canonical, ...(output !== undefined ? { output } : {}), upstream, downstream, chains }
}

/**
 * 一行摘要（给 notice），带「输出量 → 参数名」。
 *
 * @param context - 上下游
 * @returns 摘要文本
 */
export function webContextSummary(context: WebContext): string {
  const up = context.upstream.slice(0, 3).map((item) => {
    const from = item.kind === 'constant'
      ? '常数 ' + item.id + (item.value !== undefined ? '=' + item.value : '') + (item.output !== undefined ? ' ' + item.output : '')
      : item.id + '（输出「' + (item.output ?? '?') + '」）' + (item.strong === false ? '【粗组】' : '')
    return from + ' → .' + item.param
  })
  const down = context.downstream.slice(0, 3).map((item) => {
    const out = context.output !== undefined ? '输出「' + context.output + '」' : '输出'
    return out + ' → ' + item.id + '.' + item.param + (item.strong === false ? '【粗组】' : '')
  })
  const parts: string[] = []
  if (up.length > 0) parts.push('上游 ' + context.upstream.length + '：' + up.join('；'))
  if (down.length > 0) parts.push('下游 ' + context.downstream.length + '：' + down.join('；'))
  if (context.chains.length > 0) parts.push('链：' + context.chains.slice(0, 2).map((item) => item.name + ' 第' + item.step + '步').join('、'))
  if (parts.length === 0) return '网：无上下游（它是孤立公式）'
  return '网：' + parts.join('。') + '。查完整上下游用 formulas query:"web"'
}
