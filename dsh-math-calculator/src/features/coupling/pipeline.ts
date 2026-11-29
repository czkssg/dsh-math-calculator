/**
 * 编排：把多个能力连成一条显式 DAG 流程（LocalMath 方案 3.4.1 的 Pipeline 模式 + 3.6 的 DAG 增强）。
 *
 * 调用方声明「这一步用哪个能力、参数里哪些值来自前面哪一步」，
 * 本模块负责拓扑排序、环检测、缺依赖检测与参数引用替换 —— 不做任何领域决策。
 *
 * @module dsh-math-calculator/features/coupling/pipeline
 */

/** 一个编排步骤。 */
export interface PipelineStep {
  /** 步骤名，供后续步骤引用；全流程唯一 */
  as: string
  /** 要调用的能力名或 operation 名 */
  op: string
  /** 参数袋；字符串值里的 {{步骤名.字段}} 会被替换成前序输出 */
  args?: Record<string, unknown>
  /** 显式声明依赖的步骤名；省略时按参数引用推导，都没有则不建立依赖（执行顺序退回声明顺序） */
  needs?: string[]
}

/** 拓扑排序结果。 */
export interface PipelinePlan {
  /** 实际执行顺序（步骤名） */
  order: string[]
  /** 依赖边，形如 [依赖方, 被依赖方] */
  edges: Array<[string, string]>
  /** 判定步骤 */
  trace: string[]
}

/** 引用占位符：{{step}} 或 {{step.a.b}}。 */
const REF_PATTERN = /\{\{\s*([A-Za-z_][A-Za-z0-9_]*)((?:\.[A-Za-z0-9_]+)*)\s*\}\}/g

/**
 * 检查步骤声明是否合法：名字唯一、依赖存在、无环。
 *
 * @param steps - 步骤列表
 * @returns 拓扑顺序与依赖边
 * @throws Error 名字重复、依赖缺失或存在环时抛出（由调用方转成规范错误码）
 */
export function planPipeline(steps: readonly PipelineStep[]): PipelinePlan {
  if (steps.length === 0) throw new Error('至少需要一个步骤')
  const names = new Set<string>()
  for (const step of steps) {
    if (step.as.trim() === '') throw new Error('步骤名不能为空')
    if (names.has(step.as)) throw new Error('步骤名重复：' + step.as)
    names.add(step.as)
  }
  const edges: Array<[string, string]> = []
  const depends = new Map<string, Set<string>>()
  steps.forEach((step) => {
    const explicit = step.needs
    const implicit = [...referencedSteps(step.args)]
    const needs = explicit !== undefined && explicit.length > 0
      ? explicit
      : implicit
    // 没有显式依赖也不引用前序输出时不建立边：拓扑排序按声明顺序出队，
    // 否则「依赖上一步」会与 needs 反向引用撞成假环（c→a 与 a→c）。
    const bag = new Set<string>()
    for (const need of needs) {
      if (!names.has(need)) throw new Error('步骤 ' + step.as + ' 依赖了不存在的步骤：' + need)
      if (need === step.as) throw new Error('步骤不能依赖自己：' + step.as)
      bag.add(need)
      edges.push([step.as, need])
    }
    depends.set(step.as, bag)
  })
  const indegree = new Map<string, number>()
  for (const step of steps) indegree.set(step.as, depends.get(step.as)?.size ?? 0)
  const ready = steps.filter((step) => (indegree.get(step.as) ?? 0) === 0).map((step) => step.as)
  const order: string[] = []
  while (ready.length > 0) {
    const current = ready.shift() as string
    order.push(current)
    for (const step of steps) {
      const bag = depends.get(step.as)
      if (bag === undefined || !bag.has(current)) continue
      const left = (indegree.get(step.as) ?? 0) - 1
      indegree.set(step.as, left)
      if (left === 0) ready.push(step.as)
    }
  }
  if (order.length !== steps.length) {
    const stuck = steps.map((step) => step.as).filter((name) => !order.includes(name))
    throw new Error('步骤之间存在环：' + stuck.join(' → '))
  }
  const trace = ['步骤数:' + String(steps.length), '依赖边:' + String(edges.length), '顺序:' + order.join(' → ')]
  return { order, edges, trace }
}

/**
 * 取引用路径的值；路径不存在时返回 undefined。
 *
 * @param source - 输出对象
 * @param path - 点号分隔的字段路径（可为空）
 * @returns 取到的值
 */
export function readPath(source: unknown, path: string): unknown {
  if (path === '') return source
  let current: unknown = source
  for (const key of path.split('.').filter((item) => item !== '')) {
    if (current === null || typeof current !== 'object') return undefined
    current = (current as Record<string, unknown>)[key]
  }
  return current
}

/**
 * 把参数袋里的 {{步骤.字段}} 替换成前序输出。
 *
 * 只做替换与类型还原：整体就是一个占位符时取原值（保留数组/数字），
 * 混在文本里时按字符串拼接。找不到引用时保留原文，交由调用方报错。
 *
 * @param value - 任意参数值
 * @param outputs - 已完成步骤的输出
 * @returns 替换后的值
 */
export function resolveRefs(value: unknown, outputs: Map<string, unknown>): unknown {
  if (typeof value === 'string') {
    const whole = /^\{\{\s*([A-Za-z_][A-Za-z0-9_]*)((?:\.[A-Za-z0-9_]+)*)\s*\}\}$/.exec(value)
    if (whole !== null) {
      const resolved = readPath(outputs.get(whole[1]), whole[2])
      return resolved === undefined ? value : resolved
    }
    return value.replace(REF_PATTERN, (raw, name: string, path: string) => {
      const resolved = readPath(outputs.get(name), path)
      if (resolved === undefined) return raw
      return typeof resolved === 'string' ? resolved : JSON.stringify(resolved)
    })
  }
  if (Array.isArray(value)) return value.map((item) => resolveRefs(item, outputs))
  if (value !== null && typeof value === 'object') {
    const out: Record<string, unknown> = {}
    for (const [key, item] of Object.entries(value as Record<string, unknown>)) out[key] = resolveRefs(item, outputs)
    return out
  }
  return value
}

/**
 * 找出参数袋里引用到的步骤名（用于把隐式依赖补进 DAG）。
 *
 * @param args - 参数袋
 * @returns 引用到的步骤名集合
 */
export function referencedSteps(args: unknown): Set<string> {
  const found = new Set<string>()
  const scan = (value: unknown): void => {
    if (typeof value === 'string') {
      REF_PATTERN.lastIndex = 0
      let match = REF_PATTERN.exec(value)
      while (match !== null) {
        found.add(match[1])
        match = REF_PATTERN.exec(value)
      }
      return
    }
    if (Array.isArray(value)) {
      value.forEach(scan)
      return
    }
    if (value !== null && typeof value === 'object') {
      Object.values(value as Record<string, unknown>).forEach(scan)
    }
  }
  scan(args)
  return found
}
