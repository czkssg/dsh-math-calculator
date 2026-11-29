/**
 * 符号路由：把调用方写的数学动词统一到能力名，屏蔽「内核能力」与「内置实现」的差异。
 *
 * 依据 LocalMath 方案 3.3.1 的第三类路由器。这里的表是**唯一**把
 * 「用户怎么写」映射到「谁来算」的地方，避免每个入口各写一份别名。
 *
 * @module dsh-math-calculator/features/routing/symbolic
 */

import type { EngineKind } from '../registry/capabilities.js'

/** 一条符号路由。 */
export interface SymbolicRoute {
  /** 调用方写的名字（已小写） */
  requested: string
  /** 首选能力名 */
  capability: string
  /** 首选引擎 */
  engine: EngineKind
  /** 首选不可用时的内置回退能力名 */
  fallback?: string
  /** 回退能力所在引擎 */
  fallbackEngine?: EngineKind
}

/** 路由表；键为小写动词。 */
export const SYMBOLIC_ROUTES: Readonly<Record<string, SymbolicRoute>> = {
  diff: { requested: 'diff', capability: 'differentiate', engine: 'kernel', fallback: 'derivative', fallbackEngine: 'mathjs' },
  derivative: { requested: 'derivative', capability: 'differentiate', engine: 'kernel', fallback: 'derivative', fallbackEngine: 'mathjs' },
  differentiate: { requested: 'differentiate', capability: 'differentiate', engine: 'kernel', fallback: 'derivative', fallbackEngine: 'mathjs' },
  integrate: { requested: 'integrate', capability: 'integrate', engine: 'kernel', fallback: 'integral', fallbackEngine: 'mathjs' },
  integral: { requested: 'integral', capability: 'integrate', engine: 'kernel', fallback: 'integral', fallbackEngine: 'mathjs' },
  simplify: { requested: 'simplify', capability: 'simplify', engine: 'kernel', fallback: 'simplify', fallbackEngine: 'mathjs' },
  solve: { requested: 'solve', capability: 'solve', engine: 'kernel', fallback: 'solve', fallbackEngine: 'mathjs' },
  limit: { requested: 'limit', capability: 'limit', engine: 'kernel' },
  series: { requested: 'series', capability: 'series', engine: 'kernel' },
  dsolve: { requested: 'dsolve', capability: 'dsolve', engine: 'kernel', fallback: 'ode', fallbackEngine: 'mathjs' },
  roots: { requested: 'roots', capability: 'root_find', engine: 'kernel', fallback: 'roots', fallbackEngine: 'mathjs' },
  root_find: { requested: 'root_find', capability: 'root_find', engine: 'kernel', fallback: 'roots', fallbackEngine: 'mathjs' },
  eigen: { requested: 'eigen', capability: 'linalg', engine: 'kernel', fallback: 'eigen', fallbackEngine: 'mathjs' },
  linalg: { requested: 'linalg', capability: 'linalg', engine: 'kernel', fallback: 'matrix', fallbackEngine: 'mathjs' },
  optimize: { requested: 'optimize', capability: 'optimize', engine: 'kernel' },
  stats: { requested: 'stats', capability: 'stats', engine: 'kernel', fallback: 'stats', fallbackEngine: 'mathjs' },
  expand: { requested: 'expand', capability: 'expand', engine: 'builtin' },
  factor: { requested: 'factor', capability: 'factor', engine: 'builtin' },
}

/**
 * 把调用方写的名字解析成一条符号路由。
 *
 * @param name - 动词名（大小写不敏感）
 * @returns 路由；不在表内时 null
 */
export function resolveSymbolic(name: string): SymbolicRoute | null {
  return SYMBOLIC_ROUTES[name.trim().toLowerCase()] ?? null
}

/**
 * 按引擎可用性挑出实际要用的能力。
 *
 * 首选可用就用首选；否则用回退；两者都不可用时返回 null（由调用方报 unavailable）。
 *
 * @param route - 符号路由
 * @param available - 引擎可用性判定
 * @returns 实际能力名与引擎；都不可用时 null
 */
export function pickSymbolic(
  route: SymbolicRoute,
  available: (engine: EngineKind) => boolean,
): { capability: string; engine: EngineKind } | null {
  if (available(route.engine)) return { capability: route.capability, engine: route.engine }
  if (route.fallback !== undefined && route.fallbackEngine !== undefined && available(route.fallbackEngine)) {
    return { capability: route.fallback, engine: route.fallbackEngine }
  }
  return null
}
