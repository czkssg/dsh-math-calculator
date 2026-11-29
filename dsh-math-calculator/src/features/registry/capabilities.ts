/**
 * 能力注册表：把「有哪些能力、由哪个引擎提供、精确档位与成本如何」收敛成单一事实源。
 *
 * 设计依据见 docs/双体架构设计.md 的路由与耦合层一节（对应 LocalMath 方案 3.2）。
 * 注册表本身不含具体能力数据 —— 数据由调用方喂（内核能力来自内核自述，
 * 内置能力来自操作清单），避免出现「两份清单漂移」这个已经踩过的坑。
 *
 * @module dsh-math-calculator/features/registry/capabilities
 */

/** 引擎种类：内核（常驻 Python）、内置（TS 原生实现）、mathjs（轻量数值）。 */
export type EngineKind = 'kernel' | 'builtin' | 'mathjs'

/** 能力选择策略（纯函数输入，见 3.2.2）。 */
export type SelectionStrategy = 'exact_first' | 'fast_first' | 'numeric_only' | 'pinned'

/** 单条能力登记项。 */
export interface Capability {
  /** 能力名，领域动词形式，如 integrate / root_find。 */
  name: string
  /** 提供该能力的引擎。 */
  engine: EngineKind
  /** 实现档位：2 = 精确符号，1 = 数值近似，0 = 启发式。 */
  tier: number
  /** 预估成本档位 1..5，数字越小越快。 */
  cost: number
  /** 适用域标签。 */
  domains: string[]
  /** 额外依赖；为空表示随插件即可用。 */
  reqs: string[]
  /** 适配器版本，参与缓存失效。 */
  version: string
  /** 同名实现的优先序，数字大的先选。 */
  priority?: number
  /** 一句话说明，用于自描述。 */
  description?: string
}

/**
 * 可用性判定：返回该目标当前能否执行。
 *
 * 参数既可能是引擎名，也可能是 reqs 里声明的依赖名（如 python / numpy），
 * 由调用方自行判定 —— 这样「引擎没装」和「依赖没装」走同一条闸门。
 */
export type Availability = (target: EngineKind | string) => boolean

/**
 * 计算两个名字的编辑距离（Levenshtein），用于「能力名拼错时给建议」。
 *
 * @param a - 第一个字符串
 * @param b - 第二个字符串
 * @returns 需要的最少单字符增删改次数
 */
export function editDistance(a: string, b: string): number {
  if (a === b) return 0
  const rows = a.length + 1
  const cols = b.length + 1
  let prev = new Array<number>(cols)
  let curr = new Array<number>(cols)
  for (let j = 0; j < cols; j += 1) prev[j] = j
  for (let i = 1; i < rows; i += 1) {
    curr[0] = i
    for (let j = 1; j < cols; j += 1) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1
      curr[j] = Math.min(prev[j] + 1, curr[j - 1] + 1, prev[j - 1] + cost)
    }
    const swap = prev
    prev = curr
    curr = swap
  }
  return prev[cols - 1]
}

/**
 * 从候选池里挑出与目标最接近的名字（按编辑距离升序，距离相同按字典序）。
 *
 * @param name - 用户写的名字
 * @param pool - 候选能力名
 * @param limit - 最多返回几个，默认 3
 * @returns 最接近的若干名字；池为空时返回空数组
 */
export function suggestNames(name: string, pool: readonly string[], limit = 3): string[] {
  if (pool.length === 0) return []
  return [...new Set(pool)]
    .map((candidate) => ({ candidate, distance: editDistance(name.toLowerCase(), candidate.toLowerCase()) }))
    .sort((x, y) => (x.distance === y.distance ? x.candidate.localeCompare(y.candidate) : x.distance - y.distance))
    .slice(0, Math.max(0, limit))
    .map((item) => item.candidate)
}

/**
 * 按策略从同名实现里选一个。
 *
 * 纯函数：同样的输入永远同样的输出，不读外部状态（3.2.2 的硬要求）。
 *
 * @param entries - 同名能力的所有实现
 * @param strategy - 选择策略
 * @param available - 引擎可用性判定
 * @param pinnedEngine - pinned 策略指定的引擎
 * @returns 选中的实现；全部不可用时 null
 */
export function selectCapability(
  entries: readonly Capability[],
  strategy: SelectionStrategy,
  available: Availability,
  pinnedEngine?: EngineKind,
): Capability | null {
  /**
   * 过滤不可用实现：引擎本身必须可用，且 reqs 里声明的依赖也都要可用。
   *
   * 早先写成「reqs 为空就跳过可用性检查」，导致所有引擎都不可用时仍会选中条目；
   * 选择是纯函数，不能因调用方漏字段就抛异常（3.2.2）。
   */
  const usable = entries.filter((entry) =>
    available(entry.engine) && (entry.reqs ?? []).every((req) => available(req)))
  if (usable.length === 0) return null
  const priorityOf = (entry: Capability): number => entry.priority ?? 0
  const byExact = (x: Capability, y: Capability): number =>
    y.tier - x.tier || x.cost - y.cost || priorityOf(y) - priorityOf(x) || x.engine.localeCompare(y.engine)
  const byFast = (x: Capability, y: Capability): number =>
    x.cost - y.cost || y.tier - x.tier || priorityOf(y) - priorityOf(x) || x.engine.localeCompare(y.engine)
  if (strategy === 'pinned') {
    const pinned = usable.filter((entry) => entry.engine === pinnedEngine)
    return pinned.length === 0 ? null : pinned.slice().sort(byExact)[0]
  }
  if (strategy === 'numeric_only') {
    const numeric = usable.filter((entry) => entry.tier <= 1)
    return numeric.length === 0 ? null : numeric.slice().sort(byExact)[0]
  }
  if (strategy === 'fast_first') return usable.slice().sort(byFast)[0]
  return usable.slice().sort(byExact)[0]
}

/** 能力注册表本体：倒排索引 + 版本号（注册变更即递增，用于缓存整体失效）。 */
export class CapabilityRegistry {
  private readonly index = new Map<string, Capability[]>()
  private revisionCounter = 0

  /**
   * 登记一条能力；同名实现追加，不覆盖。
   *
   * @param capability - 能力登记项
   */
  register(capability: Capability): void {
    /** 补齐可选字段，避免下游为了容错到处写 ?. 判断。 */
    const normalized: Capability = { ...capability, reqs: capability.reqs ?? [] }
    const bucket = this.index.get(normalized.name)
    if (bucket === undefined) {
      this.index.set(normalized.name, [normalized])
    } else {
      bucket.push(normalized)
    }
    this.revisionCounter += 1
  }

  /**
   * 批量登记。
   *
   * @param capabilities - 能力登记项数组
   */
  registerAll(capabilities: readonly Capability[]): void {
    for (const capability of capabilities) this.register(capability)
  }

  /**
   * 把某个引擎的全部能力整体替换（用于内核自述刷新）。
   *
   * @param engine - 引擎标识
   * @param capabilities - 该引擎当前的完整能力列表
   */
  replaceEngine(engine: EngineKind, capabilities: readonly Capability[]): void {
    for (const [name, bucket] of [...this.index.entries()]) {
      const kept = bucket.filter((entry) => entry.engine !== engine)
      if (kept.length === 0) this.index.delete(name)
      else this.index.set(name, kept)
    }
    for (const capability of capabilities) this.register({ ...capability, engine })
    this.revisionCounter += 1
  }

  /**
   * 取同名的全部实现。
   *
   * @param name - 能力名
   * @returns 实现列表；不存在时为空数组
   */
  get(name: string): Capability[] {
    return this.index.get(name) ?? []
  }

  /**
   * 全部能力名（去重，字典序）。
   *
   * @returns 能力名数组
   */
  names(): string[] {
    return [...this.index.keys()].sort()
  }

  /**
   * 当前注册表版本；每次登记递增，变化即让路由缓存整体失效。
   *
   * @returns 版本号
   */
  get revision(): number {
    return this.revisionCounter
  }

  /**
   * 按策略选择能力实现。
   *
   * @param name - 能力名
   * @param strategy - 选择策略
   * @param available - 引擎可用性判定
   * @param pinnedEngine - pinned 策略指定的引擎
   * @returns 选中的实现；能力不存在或全部不可用时 null
   */
  select(name: string, strategy: SelectionStrategy, available: Availability, pinnedEngine?: EngineKind): Capability | null {
    return selectCapability(this.get(name), strategy, available, pinnedEngine)
  }

  /**
   * 能力名拼错时给最接近的 3 个建议。
   *
   * @param name - 用户写的名字
   * @param limit - 最多返回几个，默认 3
   * @returns 建议名数组
   */
  suggest(name: string, limit = 3): string[] {
    return suggestNames(name, this.names(), limit)
  }

  /**
   * 导出全部登记项（自描述用，按能力名排序）。
   *
   * @returns 能力登记项数组
   */
  describe(): Capability[] {
    return this.names().flatMap((name) => this.get(name))
  }
}
