/**
 * 类型分派：按系数的数值类型选择代数路径（LocalMath 方案 3.3.1 的第四类路由器）。
 *
 * 整数走快速路径，有理数走精确域路径，含符号走通用路径；
 * 数系提升规则是「只升不降」（ZZ 包含于 QQ 包含于 RR 包含于 CC），避免精度丢失。
 *
 * @module dsh-math-calculator/features/routing/type-dispatch
 */

import { parse } from 'mathjs'

/** 系数类型。 */
export type CoefficientType = 'int' | 'rational' | 'real' | 'complex'

/** 代数路径。 */
export type AlgebraPath = 'int' | 'rational' | 'symbolic'

/** 类型分派结果。 */
export interface TypeDispatchResult {
  /** 系数类型 */
  coefficient: CoefficientType
  /** 选中的代数路径 */
  path: AlgebraPath
  /** 判定步骤 */
  trace: string[]
}

/** 遍历节点收集常量与是否出现虚数单位。 */
function inspect(source: string): { hasSymbol: boolean; hasDecimal: boolean; hasDivision: boolean; hasImaginary: boolean } {
  let hasSymbol = false
  let hasDecimal = /\.\d|\d\./.test(source)
  let hasDivision = false
  let hasImaginary = /(?:^|[^\w])i(?:[^\w]|$)|\b(sqrt\(-|complex\()/.test(source)
  try {
    const node = parse(source)
    const visit = (value: unknown): void => {
      if (value === null || typeof value !== 'object') return
      const record = value as Record<string, unknown>
      if (record.type === 'SymbolNode') {
        const name = typeof record.name === 'string' ? record.name : ''
        if (name === 'i') hasImaginary = true
        else if (name === 'pi' || name === 'e') {
          hasDecimal = true
        } else hasSymbol = true
      }
      if (record.type === 'OperatorNode' && record.op === '/') hasDivision = true
      for (const child of Object.values(record)) {
        if (Array.isArray(child)) child.forEach(visit)
        else if (child !== null && typeof child === 'object') visit(child)
      }
    }
    visit(node)
  } catch {
    hasSymbol = /[a-zA-Z]/.test(source.replace(/\b(?:pi|e)\b/g, ''))
  }
  return { hasSymbol, hasDecimal, hasDivision, hasImaginary }
}

/**
 * 判定系数类型与代数路径。
 *
 * @param source - 表达式原文
 * @returns 分派结果
 */
export function dispatchType(source: string): TypeDispatchResult {
  const trace: string[] = []
  const facts = inspect(source)
  trace.push('hasSymbol:' + String(facts.hasSymbol))
  trace.push('hasDecimal:' + String(facts.hasDecimal))
  trace.push('hasDivision:' + String(facts.hasDivision))
  trace.push('hasImaginary:' + String(facts.hasImaginary))
  let coefficient: CoefficientType
  if (facts.hasImaginary) coefficient = 'complex'
  else if (facts.hasDecimal) coefficient = 'real'
  else if (facts.hasDivision) coefficient = 'rational'
  else coefficient = 'int'
  /**
   * 浮点与复数都走通用路径：int 精简整数快速路、rational 走精确域路，
   * real 是二进制近似、complex 需要复数算术，塞进整数路会静默丢精度。
   */
  const path: AlgebraPath = facts.hasSymbol
    ? 'symbolic'
    : coefficient === 'rational'
      ? 'rational'
      : coefficient === 'int'
        ? 'int'
        : 'symbolic'
  trace.push('coefficient:' + coefficient)
  trace.push('path:' + path)
  return { coefficient, path, trace }
}

/** 数系秩：越大越宽，提升只升不降。 */
const RANK: Readonly<Record<CoefficientType, number>> = { int: 0, rational: 1, real: 2, complex: 3 }

/**
 * 取两个类型混合后的类型（Sage 四步规则的简化版）。
 *
 * @param left - 左侧类型
 * @param right - 右侧类型
 * @returns 较宽的那个类型
 */
export function promote(left: CoefficientType, right: CoefficientType): CoefficientType {
  return RANK[left] >= RANK[right] ? left : right
}
