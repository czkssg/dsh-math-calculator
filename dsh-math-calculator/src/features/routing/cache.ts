/**
 * 路由缓存与上下文摘要。
 *
 * 依据 LocalMath 方案 3.3.3：键 = 表达式 + 域 + 注册表版本 + 上下文摘要，
 * LRU 4096 项，禁用「序列化整棵树」这类比判定本身还贵的键。
 *
 * @module dsh-math-calculator/features/routing/cache
 */

/** 单条假设，如 x > 0。 */
export interface Assumption {
  /** 符号名 */
  symbol: string
  /** 谓词，如 ">0" */
  predicate: string
}

/** 影响路由判定的上下文字段；历史、trace 不进来。 */
export interface RouteContext {
  /** 假设列表，顺序无关 */
  assumptions?: Assumption[]
  /** 精度档位：auto / fast / exact / high */
  precisionProfile?: string
  /** 单位制：SI / imperial 等 */
  unitSystem?: string
}

/**
 * 规范化上下文并按 FNV-1a 取 32 位摘要。
 *
 * 假设按 (symbol, predicate) 排序后再拼，保证书写顺序不同命中同一键；空上下文返回 0。
 *
 * @param context - 路由上下文
 * @returns 32 位无符号整数摘要
 */
export function ctxDigest(context?: RouteContext): number {
  if (context === undefined) return 0
  const assumptions = (context.assumptions ?? [])
    .map((item) => item.symbol.trim() + ':' + item.predicate.trim())
    .sort()
    .join(';')
  const parts = [assumptions, context.precisionProfile ?? '', context.unitSystem ?? ''].join('|')
  if (parts === '||' || parts === '') return 0
  let hash = 0x811c9dc5
  for (let i = 0; i < parts.length; i += 1) {
    hash ^= parts.charCodeAt(i)
    hash = Math.imul(hash, 0x01000193) >>> 0
  }
  return hash >>> 0
}

/**
 * 生成路由缓存键。
 *
 * @param expression - 待判定表达式
 * @param domain - 命中的域标签
 * @param revision - 注册表版本
 * @param digest - 上下文摘要
 * @returns 缓存键字符串
 */
export function routeKey(expression: string, domain: string, revision: number, digest: number): string {
  return expression.trim() + '\u0001' + domain + '\u0001' + String(revision) + '\u0001' + String(digest)
}

/** 定长 LRU 缓存（Map 的插入顺序即最近使用顺序）。 */
export class RouteCache<T> {
  private readonly capacity: number
  private readonly store = new Map<string, T>()

  /**
   * @param capacity - 容量，默认 4096
   */
  constructor(capacity = 4096) {
    this.capacity = Math.max(1, Math.floor(capacity))
  }

  /**
   * 读缓存；命中时把该键移到队尾。
   *
   * @param key - 缓存键
   * @returns 值；未命中为 undefined
   */
  get(key: string): T | undefined {
    const value = this.store.get(key)
    if (value === undefined) return undefined
    this.store.delete(key)
    this.store.set(key, value)
    return value
  }

  /**
   * 写缓存；超容量时淘汰最久未用的键。
   *
   * @param key - 缓存键
   * @param value - 值
   */
  set(key: string, value: T): void {
    if (this.store.has(key)) this.store.delete(key)
    this.store.set(key, value)
    while (this.store.size > this.capacity) {
      const oldest = this.store.keys().next()
      if (oldest.done === true) break
      this.store.delete(oldest.value)
    }
  }

  /**
   * 当前条目数。
   *
   * @returns 条目数
   */
  get size(): number {
    return this.store.size
  }

  /** 清空缓存。 */
  clear(): void {
    this.store.clear()
  }
}
