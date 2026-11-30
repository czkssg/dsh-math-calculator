/**
 * 单位换算（`units`）。
 *
 * ## 这一层与 `core/` 的分工
 *
 * ```
 *   core/engine.ts        负责「把中文单位归一成可计算的符号」
 *   core/units-*.ts       负责「单位数据与注册」
 *   本文件                 负责「给用户看的换算过程与说明」
 * ```
 *
 * ## 为什么要给「代入过程」
 *
 * 老插件的反馈里有一条：用户不知道换算为什么是这个数。
 * 所以输出三层：
 *
 * ```
 *   结论    1 里 = 0.5 km
 *   代入过程 1 里 = 500 m；1 km = 1000 m；故 0.5 km
 *   注意     里：市里 = 500 m。古代差异极大：周制约 415 m…
 * ```
 *
 * 第三层是**本项目的特色** —— 单位不是常量，古今中外差异巨大。
 *
 * @module dsh-math-calculator/features/numeric/units
 */

import type { Engine } from '../../core/engine.js'
import { restoreSanitizedUnitNames } from '../../core/engine.js'
import { CalcError } from '../../core/errors.js'
import { fmtNumber, FMT, trimDecimal, restoreCjkUnitNames, restoreCustomUnitNames } from '../../core/format.js'
import { defaultNotice } from '../../core/units-default-policy.js'

/** mathjs 的量纲位序（M,L,T,I,Theta,J,N）与 SI 基准单位。 */
const DIM_ORDER = ['M', 'L', 'T', 'I', 'Theta', 'J', 'N'] as const
const DIM_BASE: Record<string, string> = { M: 'kg', L: 'm', T: 's', I: 'A', Theta: 'K', J: 'cd', N: 'mol' }

/**
 * 把 mathjs 的单位值改写成 SI 基准组合。
 *
 * ## 为什么需要
 *
 * 代入过程原先直接 `String(unitValue)`，mathjs 会挑一个**同量纲的已注册单位**显示：
 * `1 MJ/kg` 被显示成 `1e+8 raddose`（吸收剂量单位）——数值没错，但读者看到的是内部代号。
 * 改成按量纲拼 SI 基准（kg·m²/s²）就没有歧义。
 *
 * @param unitValue - mathjs Unit
 * @returns 形如 `1e+8 kg*m^2/s^2`；拼不出时退回原字符串
 */
function toSiText(unitValue: unknown): string {
  const value = unitValue as { dimensions?: number[]; to?: (target: string) => { toString(): string } }
  const dims = value.dimensions ?? []
  const parts: string[] = []
  for (let index = 0; index < Math.min(DIM_ORDER.length, dims.length); index += 1) {
    const power = dims[index]
    if (power === 0) continue
    parts.push(DIM_BASE[DIM_ORDER[index]] + (power === 1 ? '' : '^' + power))
  }
  if (parts.length === 0 || typeof value.to !== 'function') return String(unitValue)
  try {
    return String(value.to(parts.join('*')))
  } catch {
    return String(unitValue)
  }
}

/** 换算结果。 */
export interface UnitsOutcome {
  result: string
  value: unknown
  notice?: string
}

/**
 * 从自然写法里解析换算对（`1 tce to GJ`、`1 bbl in L`、`2 km -> m`）。
 *
 * ## 为什么 `units` 要认这种写法
 *
 * 2026-12-01 压力测试实测：传 `{operation:"units", expression:"1 tce to GJ"}`，
 * 旧实现只看 `unitFrom`/`unitTo`，两者皆空 → 判定「没给换算」→ 回 469 条单位族目录。
 * 调用方以为拿到了答案，实际拿到一坨清单。
 *
 * 而同样写法交给 `evaluate` 能算对（`1 tce to GJ` → 29.3076 GJ）——
 * 两个 operation 行为不一致，调用方无从预判。这里补上解析。
 *
 * 注意 `in` 兼作英寸：`1 in to cm` 里 `from` 必须解析成 `in`（英寸），
 * 正则用非贪婪并把介词单独匹配，正是为此。
 *
 * @param source - 表达式（`1 tce to GJ`）
 * @returns 数值与源/目标单位；不像换算写法时返回 null
 */
export function parseConversionPhrase(source: string): { value: number; from: string; to: string } | null {
  const match = /^\s*(-?\d*\.?\d+(?:[eE][+-]?\d+)?)?\s*(.+?)\s+(?:to|in|->|→|换算成|换算为)\s+(.+?)\s*$/.exec(source)
  if (match === null) return null
  const from = (match[2] ?? '').trim()
  const to = (match[3] ?? '').trim()
  if (from === '' || to === '') return null
  const value = match[1] === undefined ? 1 : Number(match[1])
  if (!Number.isFinite(value)) return null
  return { value, from, to }
}

/**
 * 无量纲比率单位（percent / ppm 这类）。
 *
 * factor 是「1 个该单位 = 多少个整体」：percent = 0.01 就是 1% = 0.01。
 *
 * 为什么要单列一张表：mathjs 的 to 只认带基准单位的 Unit。
 * createUnit("ppm", "1e-6") 之后 1 ppm 能算成 1e-6，但
 * 1 ppm to percent 会报「Unexpected type of argument in function to」。
 * 这类换算本来也没有量纲可言，自己按比率乘除更准。
 */
const RATIO_UNITS: ReadonlyArray<{ names: readonly string[]; factor: number }> = [
  { names: ['percent', '%', '百分比', '百分数'], factor: 0.01 },
  { names: ['permille', '‰', '千分比', '千分数'], factor: 1e-3 },
  { names: ['ppm', '百万分之'], factor: 1e-6 },
  { names: ['ppb', '十亿分之'], factor: 1e-9 },
  { names: ['ppt', '万亿分之'], factor: 1e-12 },
]

/**
 * 中文量级前缀（`亿吨`、`万平方公里`）。
 *
 * 引擎层的量级展开故意要求「量级词后面不是汉字」——
 * 否则「亿万富翁」这类词会被误拆，所以 `1 亿吨` 走不到那条规则。
 * 但 units 的 from 明确是单位，语义无歧义，这里单独拆。
 */
const MAGNITUDE_PREFIXES: ReadonlyArray<{ prefix: string; scale: number }> = [
  { prefix: '万亿', scale: 1e12 },
  { prefix: '千亿', scale: 1e11 },
  { prefix: '百亿', scale: 1e10 },
  { prefix: '十亿', scale: 1e9 },
  { prefix: '亿', scale: 1e8 },
  { prefix: '千万', scale: 1e7 },
  { prefix: '百万', scale: 1e6 },
  { prefix: '十万', scale: 1e5 },
  { prefix: '万', scale: 1e4 },
]

/**
 * 拆出单位名前面的中文量级前缀。
 *
 * @param unit - 单位写法（`亿吨`、`亿平方公里`）
 * @returns 去掉前缀的单位与倍数；没有量级前缀时返回 null
 */
export function splitMagnitudePrefix(unit: string): { unit: string; scale: number; prefix: string } | null {
  const trimmed = unit.trim()
  for (const item of MAGNITUDE_PREFIXES) {
    if (trimmed.length > item.prefix.length && trimmed.startsWith(item.prefix)) {
      return { unit: trimmed.slice(item.prefix.length).trim(), scale: item.scale, prefix: item.prefix }
    }
  }
  return null
}

/**
 * 把一个单位名解析成无量纲比率。
 *
 * @param unit - 单位名，如 ppm、%、百分比
 * @returns 比率定义；不是比率单位时返回 null
 */
export function ratioScale(unit: string): { names: readonly string[]; factor: number } | null {
  const key = unit.trim().toLowerCase()
  if (key === '') return null
  for (const item of RATIO_UNITS) {
    if (item.names.some((name) => name.toLowerCase() === key)) return item
  }
  return null
}

/**
 * 单位换算。
 *
 * @param engine - 引擎
 * @param value - 数值（默认 1）
 * @param from - 源单位
 * @param to - 目标单位
 * @param terse - 精简输出
 * @returns 结果
 */
export function convertUnits(
  engine: Engine,
  value: number,
  from: string,
  to: string,
  terse = false,
  displayPrecision = 8,
): UnitsOutcome {
  if (from === '' || to === '') {
    throw new CalcError(
      'missing_params',
      '换算需要同时给 unitFrom 与 unitTo（源单位、目标单位）',
      '例如 {operation:"units", unitFrom:"里", unitTo:"km"}。' +
        '只给 unitFrom 会列出该单位的信息。',
    )
  }
  if (!Number.isFinite(value)) {
    throw new CalcError('invalid_argument', 'unitValue 必须是有限数（收到 ' + String(value) + '）', '')
  }
  /**
   * ## 目标单位不要带量级前缀
   *
   * `to:"亿吨"` 想要的是「以亿吨为单位报数」，但把量级塞进结果单位，
   * 每一步（温度下限检查、代入过程）都要跟着折算，容易只改一半。直接说清楚。
   */
  const toMagnitude = splitMagnitudePrefix(to)
  if (toMagnitude !== null) {
    throw new CalcError(
      'invalid_argument',
      '目标单位不要带量级前缀（「' + to + '」）：换成「' + toMagnitude.unit + '」再按 1e' + String(Math.round(Math.log10(toMagnitude.scale))) + ' 折算',
      '例如把 `1 亿吨` 换成 `吨`：unitFrom:"亿吨"、unitTo:"吨"。',
    )
  }
  /**
   * ## 源单位带量级前缀（`亿吨`、`万平方公里`）
   *
   * 拆成「数值 × 倍数 + 干净单位」再走正常换算。递归只下探一层 ——
   * 拆完的 unit 已不含前缀（最长的 `万亿` 也只剩单位名）。
   */
  const fromMagnitude = splitMagnitudePrefix(from)
  if (fromMagnitude !== null) {
    const amount = value * fromMagnitude.scale
    const inner = convertUnits(engine, amount, fromMagnitude.unit, to, terse, displayPrecision)
    const original = value + ' ' + from
    const expanded = amount + ' ' + fromMagnitude.unit
    return {
      ...inner,
      result: inner.result.split(expanded).join(original),
      notice: [inner.notice, '「' + fromMagnitude.prefix + '」按 1e' + String(Math.round(Math.log10(fromMagnitude.scale))) + ' 展开成 ' + amount + ' ' + fromMagnitude.unit]
        .filter((item) => item !== undefined && item !== '')
        .join('；'),
    }
  }

  /**
   * ## 无量纲比率换算自己算（mathjs 的 to 不肯接）
   *
   * 2026-12-01 采集报告实测：调用方要 1200 ppm 换成 percent。
   * 注册 ppm 之后 1 ppm 能算，但 to 拒绝无量纲 Unit。
   */
  const fromRatio = ratioScale(from)
  const toRatio = ratioScale(to)
  if (fromRatio !== null || toRatio !== null) {
    if (fromRatio === null || toRatio === null) {
      const ratioSide = fromRatio === null ? from : to
      const otherSide = fromRatio === null ? to : from
      throw new CalcError(
        'unit_mismatch',
        '「' + ratioSide + '」是无量纲比率，不能和「' + otherSide + '」互转 —— 它没有长度、质量这类量纲',
        '比率类单位：' + RATIO_UNITS.map((item) => item.names[0]).join(' / ') + '。它们之间才能互转（1 percent = 10000 ppm）。',
      )
    }
    const raw = (value * fromRatio.factor) / toRatio.factor
    const shown = trimDecimal(raw, displayPrecision)
    const numeric = Number(shown)
    return {
      result: terse
        ? shown
        : trimDecimal(value, displayPrecision) + ' ' + fromRatio.names[0] + ' = ' + shown + ' ' + toRatio.names[0],
      value: {
        numeric,
        from: fromRatio.names[0],
        to: toRatio.names[0],
        dimension: 'ratio',
        factor: fromRatio.factor / toRatio.factor,
        note: '无量纲比率：结果 = 数值 × 源比率 ÷ 目标比率',
      },
    }
  }


  /**
   * 走引擎求值，而不是自己乘除 ——
   * 这样中文归一、时代单位、自设单位全部自动生效。
   */
  let converted: unknown
  try {
    converted = engine.evaluate(value + ' ' + from + ' to ' + to)
  } catch (error) {
    throw error
  }

  /**
   * ## 数值部分必须按显示精度截断
   *
   * BigNumber 模式下 `5 cm to inch` 的原始文本是：
   * ```
   *   1.968503937007874015748031496062992125984251968503937007874015748 inch
   * ```
   * —— 63 位小数。而 `displayPrecision` 默认是 8。
   *
   * 老插件踩过同一个坑（「`5 cm to inch` 吐 21 位小数」）。
   *
   * 用正则抓行首数值而不是 `split(' ')` —— 后者在
   * 「数值 单位」之间有多个空格时会取错段。
   */
  const cut = (raw: string): string => {
    const m = /^(-?\d+(?:\.\d+)?(?:e[+-]?\d+)?)(\s+.*)?$/i.exec(raw)
    if (m === null) return raw
    const n = Number(m[1])
    if (!Number.isFinite(n)) return raw
    return trimDecimal(n, displayPrecision) + (m[2] ?? '')
  }

  const text = cut(restoreCustomUnitNames(
    restoreSanitizedUnitNames(restoreCjkUnitNames(String(converted))),
    engine.customUnits,
  ))
  const numeric = Number(String(converted).split(' ')[0])

  /** 温度不能低于绝对零度（mathjs 只管单位换行，不管物理下限）。 */
  if (Number.isFinite(numeric)) {
    let inKelvin = Number.NaN
    try {
      const parsed = engine.evaluate(numeric + ' ' + to) as { to: (target: string) => { toNumber: (target: string) => number } }
      inKelvin = Number(parsed.to('K').toNumber('K'))
    } catch { inKelvin = Number.NaN }
    if (Number.isFinite(inKelvin) && inKelvin < 0) {
      throw new CalcError(
        'invalid_argument',
        '换算结果低于绝对零度（' + inKelvin.toFixed(2) + ' K）：' + value + ' ' + from + ' → ' + to,
        '温度不能低于 0 K；检查输入值或换算方向。',
      )
    }
  }

  /**
   * ## 裸名的默认指向必须说出来
   *
   * `1 gallon to L` 到底是国际加仑还是美制加仑？`1 ton to kg` 是 907 还是 1016？
   * 同一个「英制」名下，长度用国际、容积用美制、干量用英制 —— 作者无从预期。
   *
   * 所以默认按**国际标准（1959 年国际码磅协定）**，并在 notice 里点名依据；
   * 要另一套就写具名变体（`美制加仑` / `gallonus` / `短吨`），那时不再提示。
   */
  const policyNotes: string[] = []
  for (const unit of [from, to]) {
    const note = defaultNotice(unit.trim().toLowerCase())
    if (note !== '' && !policyNotes.includes(note)) policyNotes.push(note)
  }

  if (terse) {
    return {
      result: value + ' ' + from + ' = ' + text,
      value: { value, from, to, result: numeric, defaults: policyNotes },
      ...(policyNotes.length > 0 ? { notice: policyNotes.join('；') } : {}),
    }
  }

  /** 三层输出。 */
  const lines: string[] = []
  lines.push('══════ 单位换算 ══════')
  lines.push('')
  if (value === 1) lines.push('未给 unitValue，按 1 计算。')
  lines.push('')
  lines.push('  ' + value + ' ' + from + ' = ' + text)
  lines.push('')

  /** 代入过程：两个单位各自与基准的关系。 */
  const steps: string[] = []
  try {
    const fromBase = engine.evaluate('1 ' + from)
    const toBase = engine.evaluate('1 ' + to)
    steps.push('1 ' + from + ' = ' + restoreCjkUnitNames(toSiText(fromBase)))
    steps.push('1 ' + to + ' = ' + restoreCjkUnitNames(toSiText(toBase)))
    steps.push('故结果 = ' + text)
  } catch {
    /** 拿不到基准关系时不硬编过程，只给结论。 */
  }
  if (steps.length > 0) {
    lines.push('【代入过程】')
    for (const step of steps) lines.push('  · ' + step)
    lines.push('')
  }

  /**
   * ## 注意：单位的时代/地域差异
   *
   * 这是本项目的核心价值之一 —— 同一个词在不同时代不同值。
   */
  const warnings: string[] = []
  const ERA_HINTS: Record<string, string> = {
    里: '市里 = 500 m。古代差异极大：周制约 415 m、秦汉约 415 m、清制 576 m',
    尺: '市尺 = 33.33 cm。营造尺 32 cm；历代差异更大：商 15.8、汉 23.1、元 34 cm',
    斤: '市斤 = 500 g。古代差异大：汉 250 g、唐 668 g、清 596.8 g',
    升: '市升 = 1 L。汉升约 200 mL、明升约 1073 mL —— 差 5 倍',
    亩: '市亩 ≈ 666.7 m²。周亩与清亩不同，各地也有差异',
    加仑: '默认国际（英制）= 4.546 L；美制 3.785 L，差 20%',
    吨: '默认公制 1000 kg；长吨 1016 kg、短吨 907 kg',
  }
  for (const unit of [from, to]) {
    const hint = ERA_HINTS[unit]
    if (hint !== undefined) warnings.push(unit + '：' + hint)
  }
  if (warnings.length > 0) {
    lines.push('【注意】')
    for (const warning of warnings) lines.push('  · ' + warning)
  }

  return {
    result: lines.join('\n'),
    value: {
      mode: 'convert',
      value,
      from,
      to,
      result: numeric,
      text,
      steps,
      warnings,
      defaults: policyNotes,
    },
    ...(policyNotes.length > 0 ? { notice: policyNotes.join('；') } : {}),
  }
}

/**
 * 列出某个单位的信息（只给 unitFrom 时）。
 *
 * @param engine - 引擎
 * @param unit - 单位名
 * @returns 结果
 */
export function describeUnit(engine: Engine, unit: string): UnitsOutcome {
  let base: unknown
  try {
    base = engine.evaluate('1 ' + unit)
  } catch {
    throw new CalcError(
      'unknown_unit',
      '不认识单位「' + unit + '」',
      '可用中文（里/丈/斤/时辰/亩）、英制（psi/gpm/BTU）、SI（m/kg/s）或时代单位（汉尺/唐大尺）。',
    )
  }
  const text = restoreCjkUnitNames(String(base))
  return {
    result: '  1 ' + unit + ' = ' + text,
    value: { unit, base: text },
  }
}
