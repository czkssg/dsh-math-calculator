/**
 * 域路由：按表达式特征把请求分流到计算域（LocalMath 方案 3.3.1 的第一类路由器）。
 *
 * 三条硬约束（3.3.2，来自实测踩坑）：
 * 1. 永不抛异常 —— 任何内部异常都视为「不命中」，继续下一个谓词；
 * 2. 纯函数 —— 只读输入，不缓存副作用、不做计算；
 * 3. 兜底必存在 —— 最后一域恒为真，任何输入都有去处。
 *
 * @module dsh-math-calculator/features/routing/domain
 */

import { parse } from 'mathjs'
import { RouteCache, routeKey } from './cache.js'

/** 计算域标签。 */
export type DomainName =
  | 'units'
  | 'logic'
  | 'linear_algebra'
  | 'exact_arith'
  | 'int_poly'
  | 'rat_poly'
  | 'complex'
  | 'symbolic'
  | 'numeric'
  | 'fallback'

/** 一条域谓词。 */
export interface DomainPredicate {
  /** 域标签 */
  domain: DomainName
  /** 命中说明，写进 trace */
  reason: string
  /** 判定函数，必须永不抛异常 */
  supports: (source: string, node: unknown) => boolean
}

/** 遍历 mathjs 节点，收集节点类型集合与符号名集合。 */
function walk(node: unknown, types: Set<string>, symbols: Set<string>): void {
  if (node === null || typeof node !== 'object') return
  const record = node as Record<string, unknown>
  const type = typeof record.type === 'string' ? record.type : ''
  if (type !== '') types.add(type)
  if (type === 'SymbolNode' && typeof record.name === 'string') symbols.add(record.name)
  for (const value of Object.values(record)) {
    if (Array.isArray(value)) {
      for (const item of value) walk(item, types, symbols)
    } else if (value !== null && typeof value === 'object') {
      walk(value, types, symbols)
    }
  }
}

/** 全为整数时返回 true（含 +-*^ 与括号，但不含小数与除法）。 */
function looksIntegerArithmetic(source: string): boolean {
  if (!/^[\d\s+\-*/^().]+$/.test(source)) return false
  if (/\.\d|\d\./.test(source)) return false
  if (source.includes('/')) return false
  const digits = source.replace(/[^\d]/g, '')
  return digits.length > 0
}

/** 是否含虚数单位（独立成项或紧贴数字），不含普通字母变量。 */
function hasImaginaryUnit(source: string): boolean {
  return /(?:^|[^\w])i(?:$|[^\w])|\d\s*[ij](?:$|[^\w])/.test(source)
}

/** 含除法且两侧都是整数时视为有理数路径。 */
function looksRational(source: string): boolean {
  return /\d+\s*\/\s*\d+/.test(source) && !/\./.test(source) && !/[a-zA-Z]/.test(source)
}

/** 谓词表；顺序即优先级，最后一条必须是兜底。 */
export const DOMAIN_PREDICATES: readonly DomainPredicate[] = [
  {
    domain: 'units',
    reason: '含单位记号',
    supports: (source) => /(?:^|[\s\d)])(?:kg|g|mg|km|m|cm|mm|s|ms|h|min|L|mL|J|kW|W|N|Pa|K|degC|V|A|ohm|Hz|mol|cd|rad|deg)(?![a-zA-Z])/.test(source),
  },
  {
    domain: 'logic',
    reason: '含关系或逻辑运算',
    supports: (source, node) => {
      const types = new Set<string>()
      walk(node, types, new Set<string>())
      return types.has('OperatorNode') && /[<>]=?|[!=]=|&&|\|\||\band\b|\bor\b|\bnot\b/.test(source)
    },
  },
  {
    domain: 'linear_algebra',
    reason: '含矩阵记号或线代函数',
    supports: (source) => /\[\[|\b(?:det|inv|transpose|eigenvalues?|eigenvectors?|rank|trace|lusolve|matrix)\s*\(/.test(source),
  },
  {
    domain: 'exact_arith',
    reason: '纯整数算术',
    supports: (source) => looksIntegerArithmetic(source) && !/[a-zA-Z]/.test(source),
  },
  {
    domain: 'rat_poly',
    reason: '有理系数（整数相除）',
    supports: (source) => looksRational(source),
  },
  {
    domain: 'complex',
    reason: '含虚数单位',
    supports: (source) => hasImaginaryUnit(source),
  },
  {
    domain: 'int_poly',
    reason: '整数系数多项式（含符号）',
    supports: (source, node) => {
      const types = new Set<string>()
      const symbols = new Set<string>()
      walk(node, types, symbols)
      if (symbols.size === 0) return false
      const values = source.match(/\d+\.\d+/g)
      return values === null && !/\b(?:sin|cos|tan|exp|log|sqrt|ln|asin|acos|atan|sinh|cosh|tanh)\s*\(/.test(source)
    },
  },
  {
    domain: 'symbolic',
    reason: '含超越函数的符号式',
    supports: (source, node) => {
      const symbols = new Set<string>()
      walk(node, new Set<string>(), symbols)
      return symbols.size > 0
    },
  },
  {
    domain: 'numeric',
    reason: '纯数值（含小数）',
    supports: (source) => /^[\d\s+\-*/^().eE]+$/.test(source) && /\d/.test(source),
  },
  {
    domain: 'fallback',
    reason: '兜底域（任何输入都有去处）',
    supports: () => true,
  },
]

/** 域路由结果。 */
export interface DomainRouteResult {
  /** 命中的域 */
  domain: DomainName
  /** 命中理由 */
  reason: string
  /** 判定步骤，便于解释「为什么落在这个域」 */
  trace: string[]
}

/**
 * 域判定缓存（LRU 1024 项）。
 *
 * ## 为什么值得缓存
 *
 * 一次判定要把整条表达式 `parse` 一遍再跑十几个谓词 —— 长公式（几百字符）
 * 是毫秒级，而 `evaluate` / `route` / `calc` 每条输入都要判一次。
 * 键里的「注册表版本」直接取谓词表长度：谓词表一改旧键自然失效，
 * 不用另外维护一个会忘记 bump 的版本号。
 */
const routeCache = new RouteCache<DomainRouteResult>(1024)
/** 缓存命中次数（`routeCacheStats` 用）。 */
let routeCacheHits = 0

/**
 * 判定表达式应落到哪个域（带缓存）。
 *
 * 缓存命中也返回同一结果 —— 调用方都只读，不会改坏缓存对象。
 *
 * @param source - 表达式原文
 * @returns 域路由结果
 */
export function routeDomain(source: string): DomainRouteResult {
  const key = routeKey(source, 'domain', DOMAIN_PREDICATES.length, 0)
  const cached = routeCache.get(key)
  if (cached !== undefined) {
    routeCacheHits += 1
    return cached
  }
  const fresh = routeDomainUncached(source)
  routeCache.set(key, fresh)
  return fresh
}

/**
 * 路由缓存统计（`route` 的输出会带上，便于确认缓存真在工作）。
 *
 * @returns 命中次数与当前条目数
 */
export function routeCacheStats(): { hits: number; size: number } {
  return { hits: routeCacheHits, size: routeCache.size }
}

/** 清空路由缓存（测试用；也用于「改了单位/域注册表」之后）。 */
export function clearRouteCache(): void {
  routeCache.clear()
  routeCacheHits = 0
}

/**
 * 不做缓存的域判定（`routeDomain` 的内核）。
 *
 * 谓词内部异常一律视为不命中；最后一条兜底谓词恒为真，因此不会返回 null。
 *
 * @param source - 表达式原文
 * @returns 域路由结果
 */
function routeDomainUncached(source: string): DomainRouteResult {
  const trace: string[] = []
  let node: unknown = null
  try {
    node = parse(source)
    trace.push('parse:ok')
  } catch {
    trace.push('parse:failed（按原文特征判定）')
    node = null
  }
  for (const predicate of DOMAIN_PREDICATES) {
    let hit = false
    try {
      hit = predicate.supports(source, node)
    } catch {
      hit = false
    }
    trace.push(predicate.domain + (hit ? ':命中' : ':跳过'))
    if (hit) return { domain: predicate.domain, reason: predicate.reason, trace }
  }
  return { domain: 'fallback', reason: '兜底域（任何输入都有去处）', trace }
}
