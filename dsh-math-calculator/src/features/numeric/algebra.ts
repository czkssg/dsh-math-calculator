/**
 * 代数（solve / derivative / integral / simplify / expand / roots）。
 *
 * ## ★ 2026-11-13 重写：改用 algebrite 的现成能力
 *
 * 用户提醒「不能找现成的开源计算代码吗」之后我查了自己**已装**的
 * `algebrite` 的完整 API，发现它早就有：
 *
 * ```
 *   roots(expr, var)         求根，支持多项式与线性
 *   nroots(expr, var)        数值求根（含复根）
 *   defint(expr, var, a, b)  定积分
 *   derivative / integral / simplify / expand / factor / taylor
 * ```
 *
 * 而我上一版手写了「采样插值反推多项式系数 + 高斯消元 + 数值扫描」——
 * **那是重新发明轮子**，而且更不可靠（采样插值在非多项式上会给出假根）。
 *
 * ## 现在的分工
 *
 * ```
 *   algebrite   求根 / 符号微积分 / 化简 / 展开     ← 库的强项
 *   mathjs      polynomialRoot（精确 + 复数根）      ← 库的强项
 *   自写        恒等式与矛盾式的**分类**            ← 库不做这个判断
 * ```
 *
 * 第三条是真正必须自写的：`x=x` 有无穷多解，而任何求根器都会
 * 给出一堆采样点当「根」。
 *
 * @module dsh-math-calculator/features/numeric/algebra
 */

import Algebrite from 'algebrite'
import type { Engine } from '../../core/engine.js'
import { create, all, type MathJsInstance } from 'mathjs'
import { CalcError } from '../../core/errors.js'

/**
 * 浮点实例：数值扫描专用。
 *
 * 为什么不能用主引擎：主引擎是 BigNumber 配置，`2^x` 在 x=3800 时列宽爆炸，
 * 单点求值就要几十毫秒；而扫描要打 6000 个点。浮点数足够（只用来判断符号变化）。
 */
const scanMath = create(all, { number: 'number', precision: 64 }) as MathJsInstance

/** 代数结果。 */
export interface AlgebraOutcome {
  /** 正文。 */
  result: string
  /** 结构化值。 */
  value: unknown
  /** 额外提示。 */
  notice?: string
}

/**
 * mathjs 语法 → algebrite 语法。
 *
 * @param source - mathjs 风格表达式
 * @returns algebrite 风格
 */
export function toAlgebrite(source: string): string {
  return source
    .replace(/\*\*/g, '^')
    .replace(/\bln\s*\(/g, 'log(')
    .replace(/π/g, 'pi')
    .replace(/×/g, '*')
    .replace(/÷/g, '/')
}

/**
 * algebrite 语法 → mathjs 语法。
 *
 * @param source - algebrite 输出
 * @returns mathjs 风格
 */
export function fromAlgebrite(source: string): string {
  return source.replace(/\bpi\b/g, 'π').trim()
}

/**
 * 把十进制小数常量转成分数表达式（`0.3` → `(3/10)`）。
 *
 * ## 为什么必须转
 *
 * algebrite 的 `roots` 是**精确**引擎，遇到浮点系数直接抛：
 *
 * ```
 *   Algebrite.roots('0.3*x-200000', 'x')
 *   → Stop: floating point numbers in polynomial
 *   Algebrite.roots('(3/10)*x-200000', 'x')
 *   → 2000000/3                                   ✅
 * ```
 *
 * 不转的后果（2026-12-01 压力测试实测）：`solve "200000 = 0.3*x"`
 * 走 nroots 兜底，nroots 输出 `666666.666667...`（尾部省略号），
 * 解析失败 → 报 **no_solution**。真实需求「每公里 0.3 元，20 万够跑多少公里」
 * 就这么算不出来。
 *
 * 转成分数后走精确路径，结果是干净的 `2000000/3`。
 *
 * @param source - 表达式
 * @returns 小数已转成分数的表达式
 */
export function decimalConstantsToFractions(source: string): string {
  return source.replace(/(?<![\w.])(\d+)\.(\d+)(?![\w.])/g, (_m, intPart: string, digits: string) => {
    const denominator = 10n ** BigInt(digits.length)
    const numerator = BigInt(intPart + digits)
    const gcd = (a: bigint, b: bigint): bigint => (b === 0n ? a : gcd(b, a % b))
    const g = gcd(numerator, denominator)
    return '(' + String(numerator / g) + '/' + String(denominator / g) + ')'
  })
}

/**
 * 判断方程是恒等式、矛盾式，还是可解。
 *
 * ## 为什么这一步必须自写
 *
 * 任何求根器对 `x = x` 的处理都是「在区间内采样找符号变化」，
 * 而恒等式的函数值处处为 0，于是：
 *
 * ```
 *   老插件实测：x = x  →  返回 12 个「解」
 * ```
 *
 * 那是**假根**，比报错更危险 —— 用户会以为工具算出了 12 个解。
 *
 * @param engine - 引擎
 * @param equation - 方程（含 `=`）
 * @returns 判定结果
 */
export function classifyEquation(
  engine: Engine,
  equation: string,
): { kind: 'identity' | 'contradiction' | 'solvable'; residual: string; variable: string } {
  const parts = equation.split('=')
  if (parts.length !== 2) {
    throw new CalcError(
      'invalid_argument',
      '方程必须有一个等号（收到 ' + (parts.length - 1) + ' 个）',
      '例如 `2x+3=7`。不等式请用 compare 操作。',
    )
  }
  const left = parts[0].trim()
  const right = parts[1].trim()
  const residual = '(' + left + ')-(' + right + ')'

  /** 找出自由符号。 */
  const KNOWN = new Set([
    'pi', 'e', 'i', 'PI', 'E', 'tau',
    'sin', 'cos', 'tan', 'asin', 'acos', 'atan', 'atan2',
    'sinh', 'cosh', 'tanh', 'asinh', 'acosh', 'atanh',
    'log', 'log10', 'log2', 'exp', 'sqrt', 'cbrt', 'abs', 'sign',
    'floor', 'ceil', 'round', 'max', 'min', 'pow', 'mod',
  ])
  /**
   * 科学计数法里的 `e8` 不是变量：`1.2e8` 曾被扫成一个未知数 `e8`，
   * 于是 `50000*p = 0.5*1.2e8` 报「2 个未知数」。先抹掉指数部分再扫。
   */
  const symbolScan = equation.replace(/(?<=\d)[eE][+-]?\d+/g, '')
  const symbols: string[] = []
  for (const match of symbolScan.matchAll(/[A-Za-z_][A-Za-z0-9_]*/g)) {
    const name = match[0]
    if (!KNOWN.has(name) && !symbols.includes(name)) symbols.push(name)
  }
  const variable = symbols[0] ?? 'x'

  if (symbols.length === 0) {
    const value = Number(engine.evaluate(residual))
    return {
      kind: Math.abs(value) < 1e-12 ? 'identity' : 'contradiction',
      residual,
      variable,
    }
  }

  /** 采样判定（足够抓恒等式与矛盾式）。 */
  const samples = [0.317, 1.23, -0.77, 2.91, -1.53, 3.7]
  const values: number[] = []
  for (const sample of samples) {
    const scope: Record<string, number> = {}
    for (const v of symbols) scope[v] = sample * (1 + v.length * 0.1)
    try {
      const v = Number(engine.evaluate(residual, scope))
      if (Number.isFinite(v)) values.push(v)
    } catch {
      continue
    }
  }

  if (values.length >= 3) {
    if (values.every((v) => Math.abs(v) < 1e-9)) {
      return { kind: 'identity', residual, variable }
    }
    const first = values[0]
    if (Math.abs(first) > 1e-9 && values.every((v) => Math.abs(v - first) < 1e-9)) {
      return { kind: 'contradiction', residual, variable }
    }
  }

  return { kind: 'solvable', residual, variable }
}

/**
 * 解方程。
 *
 * ## 求解走 algebrite 的 `roots`
 *
 * 实测（2026-11-13）：
 *
 * ```
 *   A.roots('x^2-4', 'x')     → [-2,2]
 *   A.roots('2x+3-7', 'x')    → 2
 *   A.nroots('x^3-x', 'x')    → 数值解（含复根）
 * ```
 *
 * @param engine - 引擎
 * @param equation - 方程（`2x+3=7` 或逗号分隔的方程组）
 * @returns 结果
 */
export function solveEquation(engine: Engine, equation: string): AlgebraOutcome {
  if (equation.includes(',')) return solveMulti(engine, equation)

  const classified = classifyEquation(engine, equation)

  if (classified.kind === 'identity') {
    throw new CalcError(
      'singular',
      '这个方程是恒等式：' + equation + '（移项后恒为 0）',
      '恒等式有**无穷多解**，不是「算不出」。' +
        '若你想解的是别的方程，检查两边是否不小心写成了一样的。',
    )
  }
  if (classified.kind === 'contradiction') {
    throw new CalcError(
      'no_solution',
      '这个方程无解：' + equation + '（移项后恒为非零常数）',
      '两边矛盾（例如 `x=x+1`）。检查是否写错了常数项。',
    )
  }

  /**
   * 多未知数检测（R49）：`x+y=3` 只解出一个变量是没意义的——
   * 它是「两个未知数一个方程」，**解不唯一**，不是「没有实数解」。
   *
   * 以前只取 symbols[0] 当变量、把 y 当常数，于是 algebrite 找不到根，
   * 报「没有找到实数解」——**这个诊断是错的**。
   */
  const freeSymbols = new Set<string>()
  const symbolScan = equation.replace(/(?<=\d)[eE][+-]?\d+/g, '')
  for (const match of symbolScan.matchAll(/[A-Za-z_][A-Za-z0-9_]*/g)) {
    const name = match[0]
    if (['pi', 'e', 'i', 'PI', 'E', 'tau', 'sin', 'cos', 'tan', 'asin', 'acos', 'atan', 'atan2', 'sinh', 'cosh', 'tanh', 'asinh', 'acosh', 'atanh', 'log', 'log10', 'log2', 'exp', 'sqrt', 'cbrt', 'abs', 'sign', 'floor', 'ceil', 'round', 'max', 'min', 'pow', 'mod'].includes(name)) continue
    if (/\./.test(name)) continue
    freeSymbols.add(name)
  }
  if (freeSymbols.size > 1) {
    throw new CalcError(
      'singular',
      '这是 ' + freeSymbols.size + ' 个未知数、1 个方程：「' + equation + '」有多组解',
      '未知数：' + [...freeSymbols].join('、') + '。要定下来需补足方程（用逗号分隔多式），或用 system 解线性方程组。',
    )
  }
  const variable = classified.variable
  const source = toAlgebrite(classified.residual)

  /**
   * 精确引擎不吃浮点系数：转成分数再求根（见 `decimalConstantsToFractions`）。
   * 转不了（如含函数调用）也无妨——原样交给 `roots`，失败再退 `nroots`。
   */
  const exactSource = decimalConstantsToFractions(source)

  /** 先试精确根。 */
  let text = ''
  try {
    text = Algebrite.roots(exactSource, variable).toString()
  } catch {
    text = ''
  }

  /**
   * 精确根解析不出数值时也要退数值根。
   *
   * algebrite 对纯三次式（`x^3-8`、`x^3-2500`）给的是 `-2*(-1)^(1/3)` 这类符号式，
   * parseRootList 一个都认不出 —— 旧逻辑只在 text 为空时才退 nroots，于是把
   * 「有三个实/复根」误报成「没有实数解」。
   */
  let values: Array<number | { re: number; im: number }> = parseRootList(text)
  let numericNotice: string | undefined
  if (values.length === 0) {
    try {
      text = Algebrite.nroots(source, variable).toString()
      values = parseRootList(text)
    } catch (error) {
      /**
       * nroots 只认多项式：超越方程（exp/log/sin）会抛 "nroots: polynomial?"。
       * 改走数值扫描 —— 真实问题里「故障率 0.5%/年，几年报废一半」全在这一类。
       */
      const scanned = scanNumericRoots(engine, source, variable)
      if (scanned.length === 0) {
        throw new CalcError(
          'invalid_argument',
          '这个方程解不出来：' + equation + '（' +
            (error instanceof Error ? error.message.slice(0, 60) : '未知原因') + '）',
          '超越方程在 ±1e4 内没扫到实根。确认变量是 ' + variable + '，且根落在这个范围里。',
        )
      }
      values = scanned
      numericNotice = '这是超越方程：用数值扫描求的实根（范围 ±1e4，精度约 1e-9）。'
    }
  }

  if (values.length === 0) {
    throw new CalcError(
      'no_solution',
      '这个方程没有找到实数解：' + equation,
      '可能只有复根（用 operation:"roots" 看全部根）。',
    )
  }

  const isComplex = values.some((v) => typeof v !== 'number')
  const shown = values.map((v) => (typeof v === 'number' ? String(v) : formatComplex(v)))

  /**
   * 含复根 ≠ 实数域无解：`x^3=8` 有实根 2，另两个是复根。
   * 旧文案一律说「实数域内无解」，把有实根的方程也说成无解（用户会被误导）。
   */
  const realCount = values.filter((v) => typeof v === 'number').length
  const complexNotice = !isComplex
    ? undefined
    : realCount > 0
      ? '另有 ' + (values.length - realCount) + ' 个复数根（不在实数轴上）；要实数解就取其中的实根。'
      : '解含复数根 —— 实数域内该方程无解。'
  const notice = numericNotice === undefined
    ? complexNotice
    : complexNotice === undefined ? numericNotice : complexNotice + ' ' + numericNotice
  const label = isComplex
    ? '多项式精确解（含复数根，共 ' + values.length + ' 个）：'
    : numericNotice === undefined ? '多项式精确解：' : '数值解（共 ' + values.length + ' 个）：'

  return {
    result: label + variable + ' = ' + shown.join('，' + variable + ' = '),
    value: values,
    notice,
  }
}

/**
 * 扫描数值实根（超越方程兜底）。
 *
 * 为什么要有它：Algebrite 的 nroots 只认多项式，遇到 exp/log/sin 直接抛
 * "nroots: polynomial?"。而真实问题里「0.5%/年故障率，几年报废一半」全是超越方程
 * —— 报「解不出来」等于把最常见的一类需求挡在门外。
 *
 * 做法：分三档区间扫描符号变化，再二分到机器精度；根按相对误差去重。
 * 只找实根（复根仍走 roots），最宽到 ±1e4。
 *
 * @param engine - 引擎
 * @param residual - 已移项到一侧的表达式（求它等于 0 的点）
 * @param variable - 变量名
 * @returns 实根（升序、去重，最多 20 个）
 */
export function scanNumericRoots(engine: Engine, residual: string, variable: string): number[] {
  /** 一次编译、多次求值：扫描 6000 个点，逐次 parse 会慢一个量级。 */
  let compiled: { evaluate: (scope: Record<string, number>) => unknown } | null = null
  try {
    compiled = scanMath.parse(residual).compile() as { evaluate: (scope: Record<string, number>) => unknown }
  } catch {
    compiled = null
  }

  const evaluateAt = (x: number): number => {
    try {
      const raw = compiled !== null
        ? compiled.evaluate({ [variable]: x })
        : scanMath.evaluate(residual, { [variable]: x })
      const n = typeof raw === 'number' ? raw : Number(raw)
      return Number.isFinite(n) ? n : Number.NaN
    } catch {
      return Number.NaN
    }
  }

  /**
   * 真穿越才算根：exp 类函数在大自变量处下溢成 0，左右两边都是 0，
   * 会被误判为「根」。要求根的两侧异号（单侧恰为 0 也收，那是精确零点）。
   */
  const isCrossing = (root: number): boolean => {
    const delta = Math.max(1e-6, Math.abs(root) * 1e-6)
    const left = evaluateAt(root - delta)
    const right = evaluateAt(root + delta)
    if (Number.isNaN(left) || Number.isNaN(right)) return false
    if (left === 0 && right === 0) return false
    return left === 0 || right === 0 || (left < 0) !== (right < 0)
  }

  const roots: number[] = []
  /**
   * 四档窗口从细到粗：细窗口保证小数根不漏，粗窗口保证慢衰减（t 上千）不漏。
   * 最宽一档到 ±1e4 —— 与提示语文案一致（早先只扫到 ±1e3，文案却写 ±1e4）。
   */
  const windows = [
    { from: -10, to: 10, step: 0.01 },
    { from: -100, to: 100, step: 0.1 },
    { from: -1e3, to: 1e3, step: 1 },
    { from: -1e4, to: 1e4, step: 10 },
  ]

  for (const window of windows) {
    let left = window.from
    let leftValue = evaluateAt(left)
    for (let x = window.from + window.step; x <= window.to + window.step / 2; x += window.step) {
      const rightValue = evaluateAt(x)
      if (!Number.isNaN(leftValue) && !Number.isNaN(rightValue)) {
        if ((leftValue < 0) !== (rightValue < 0) || leftValue === 0 || rightValue === 0) {
          let low = left
          let high = x
          let lowValue = leftValue
          for (let i = 0; i < 80; i += 1) {
            const middle = (low + high) / 2
            if (middle === low || middle === high) break
            const middleValue = evaluateAt(middle)
            if (Number.isNaN(middleValue)) break
            if (middleValue === 0) {
              low = middle
              high = middle
              break
            }
            if ((lowValue < 0) === (middleValue < 0)) {
              low = middle
              lowValue = middleValue
            } else {
              high = middle
            }
          }
          const found = (low + high) / 2
          if (isCrossing(found)) roots.push(found)
        }
      }
      left = x
      leftValue = rightValue
    }
  }

  /** 去重：相对误差 1e-6 内算同一个根。 */
  const sorted = roots.filter((v) => Number.isFinite(v)).sort((a, b) => a - b)
  const unique: number[] = []
  for (const value of sorted) {
    const last = unique[unique.length - 1]
    if (last === undefined || Math.abs(value - last) > 1e-6 * Math.max(1, Math.abs(last))) {
      unique.push(Number(value.toFixed(10)))
    }
  }
  /**
   * 上限 20：超过它说明根太密 —— 周期方程（sin(x)=0.5）在 ±1e4 内有上千个根，
   * 截断出一段清单会让调用方以为「解就这些」。宁可明确拒绝，也不给假完整。
   */
  const MAX_ROOTS = 20
  if (unique.length > MAX_ROOTS) {
    throw new CalcError(
      'invalid_argument',
      '这个方程在 ±1e4 内找到 ' + unique.length + ' 个实根，根太密（像周期方程）',
      'sin(x)=0.5 这类方程有无穷多解，列一段截断的根会误导。请把定义域写进方程（如 0<x<10），或改用 operation:"roots"。',
    )
  }
  return unique
}

/**
 * 解析 algebrite 的根列表输出。
 *
 * 支持三种形态：
 * ```
 *   [-2,2]                          多个实根
 *   2                               单根
 *   [-1/2,1/2]                      分数
 *   [0.5-0.866i,0.5+0.866i]         复数
 * ```
 *
 * @param text - algebrite 输出
 * @returns 根列表
 */
function parseRootList(text: string): Array<number | { re: number; im: number }> {
  const body = text.trim().replace(/^\[/, '').replace(/\]$/, '')
  if (body === '') return []
  const out: Array<number | { re: number; im: number }> = []

  /** 按顶层逗号切分（跳过嵌套括号内的逗号）。 */
  const chunks: string[] = []
  let depth = 0
  let current = ''
  for (const ch of body) {
    if (ch === '(' || ch === '[') depth += 1
    if (ch === ')' || ch === ']') depth -= 1
    if (ch === ',' && depth === 0) {
      chunks.push(current.trim())
      current = ''
      continue
    }
    current += ch
  }
  if (current.trim() !== '') chunks.push(current.trim())

  for (const chunk of chunks) {
    /** 复数：含 `i`。 */
    if (/i/.test(chunk)) {
      const complex = parseComplex(chunk)
      if (complex !== null) out.push(complex)
      continue
    }
    /** 分数：`a/b`。 */
    const frac = /^(-?\d+(?:\.\d+)?)\/(\d+(?:\.\d+)?)$/.exec(chunk)
    if (frac !== null) {
      out.push(Number(frac[1]) / Number(frac[2]))
      continue
    }
    /**
     * `nroots` 会输出 `666666.666667...` 这种带尾部省略号的近似值，
     * 直接 `Number()` 得 NaN 会让整条解被丢掉（看起来像「没有实数解」）。
     */
    const cleaned = chunk.replace(/\.\.\.$/, '')
    const n = Number(cleaned)
    if (Number.isFinite(n)) out.push(Number(n.toFixed(10)))
  }
  return out
}

/**
 * 解析 algebrite 的复数形态（`0.5-0.866i`、`-1i`、`i`）。
 *
 * @param text - 复数字符串
 * @returns 复数；解析失败返回 null
 */
function parseComplex(text: string): { re: number; im: number } | null {
  /** nroots 输出带尾部省略号（`1.732051...*i`），先剥掉再匹配。 */
  const cleaned = text.replace(/\s/g, '').replace(/\.\.\./g, '').replace(/\*i/g, 'i')
  /** 纯虚数 `±1i` / `±ai` / `i`。 */
  const pureImag = /^([+-]?\d*\.?\d*)i$/.exec(cleaned)
  if (pureImag !== null) {
    const coeff = pureImag[1]
    const im = coeff === '' || coeff === '+' ? 1 : coeff === '-' ? -1 : Number(coeff)
    return Number.isFinite(im) ? { re: 0, im } : null
  }
  /** `a±bi`。 */
  const full = /^([+-]?\d*\.?\d*)([+-]\d*\.?\d*)i$/.exec(cleaned)
  if (full !== null) {
    const re = Number(full[1])
    const imPart = full[2]
    const im = imPart === '+' ? 1 : imPart === '-' ? -1 : Number(imPart)
    if (Number.isFinite(re) && Number.isFinite(im)) return { re, im }
  }
  return null
}

/** 格式化复数。 */
function formatComplex(c: { re: number; im: number }): string {
  const re = Math.abs(c.re) < 1e-10 ? 0 : Number(c.re.toFixed(6))
  const im = Math.abs(c.im) < 1e-10 ? 0 : Number(c.im.toFixed(6))
  if (im === 0) return String(re)
  if (re === 0) return String(im) + 'i'
  return re + (im > 0 ? '+' : '') + im + 'i'
}

/**
 * 符号微积分与化简。
 *
 * @param operation - 操作
 * @param expression - 表达式
 * @param variable - 变量
 * @param from - 定积分下限
 * @param to - 定积分上限
 * @returns 结果
 */
export function symbolicOperation(
  operation: 'derivative' | 'integral' | 'simplify' | 'expand',
  expression: string,
  variable = 'x',
  from?: number,
  to?: number,
): AlgebraOutcome {
  const source = toAlgebrite(expression)

  /**
   * ## 定积分走 algebrite 的 `defint`
   *
   * 实测：`A.defint('x^2','x',0,3)` → **9**（精确）。
   *
   * 上一版我自己做「先求原函数再代入上下限」，
   * 而 `defint` 直接给结果且不会有代入误差。
   */
  if (operation === 'integral' && from !== undefined && to !== undefined) {
    let out: string
    try {
      out = Algebrite.defint(source, variable, from, to).toString()
    } catch (error) {
      throw new CalcError(
        'invalid_argument',
        '定积分算不出来：' + expression + '（' +
          (error instanceof Error ? error.message.slice(0, 50) : '未知') + '）',
        '检查被积函数是否在区间内连续，以及积分变量是否正确。',
      )
    }
    const value = Number(out)
    return {
      result: '定积分 ∫(' + expression + ') d' + variable + '，从 ' + from + ' 到 ' + to + '\n  = ' + out,
      value: Number.isFinite(value) ? value : out,
    }
  }

  if (operation === 'derivative') {
    const out = fromAlgebrite(Algebrite.derivative(source, variable).toString())
    return { result: out, value: out }
  }

  if (operation === 'integral') {
    const out = fromAlgebrite(Algebrite.integral(source, variable).toString())
    return {
      result: out + ' + C',
      value: out,
      notice: '不定积分，`+ C` 表示任意常数。',
    }
  }

  if (operation === 'simplify') {
    const out = fromAlgebrite(Algebrite.simplify(source).toString())
    return { result: out, value: out }
  }

  const out = fromAlgebrite(Algebrite.expand(source).toString())
  return { result: out, value: out }
}

/**
 * 求根（`roots`）。
 *
 * @param engine - 引擎
 * @param expression - 表达式（隐含 `= 0`）
 * @param variable - 变量
 * @returns 结果
 */
export function findRoots(engine: Engine, expression: string, variable = 'x'): AlgebraOutcome {
  const source = toAlgebrite(expression)
  let text = ''
  try {
    text = Algebrite.roots(source, variable).toString()
  } catch {
    text = ''
  }
  if (text === '' || text === '[]') {
    try {
      text = Algebrite.nroots(source, variable).toString()
    } catch (error) {
      throw new CalcError(
        'invalid_argument',
        '求不出根：' + expression + '（' +
          (error instanceof Error ? error.message.slice(0, 50) : '未知') + '）',
        '确认表达式含变量 ' + variable + ' 且是代数表达式。',
      )
    }
  }

  const values = parseRootList(text)
  const real = values
    .map((v) => (typeof v === 'number' ? v : Math.abs(v.im) < 1e-9 ? v.re : null))
    .filter((v): v is number => v !== null)
    .sort((a, b) => a - b)

  return {
    result: variable + ' = ' + real.map(String).join('，' + variable + ' = '),
    value: real,
    notice: real.length === 0 ? '没有实根（可能全是复根）。' : undefined,
  }
}

/**
 * 解多元方程组。
 *
 * @param engine - 引擎
 * @param equation - 逗号分隔的方程
 * @returns 结果
 */
function solveMulti(engine: Engine, equation: string): AlgebraOutcome {
  const equations = equation.split(',').map((e) => e.trim()).filter((e) => e !== '')
  if (equations.length < 2) {
    throw new CalcError('invalid_argument', '多方程需要至少两条（逗号分隔）', '例如 `x+y=5, x-y=1`。')
  }

  const blacklist = new Set(['pi', 'e', 'i', 'PI', 'E', 'sin', 'cos', 'tan', 'log', 'exp', 'sqrt'])
  const vars: string[] = []
  for (const eq of equations) {
    for (const m of eq.matchAll(/[A-Za-z_][A-Za-z0-9_]*/g)) {
      if (!blacklist.has(m[0]) && !vars.includes(m[0])) vars.push(m[0])
    }
  }
  if (vars.length !== equations.length) {
    throw new CalcError(
      'invalid_argument',
      '方程数 ' + equations.length + ' 与未知数 ' + vars.length + '（' + vars.join(',') + '）不匹配',
      '唯一解需要方程数 = 未知数。',
    )
  }

  /**
   * 用采样反推线性系数（每个方程在若干点上求值）。
   *
   * 只处理线性方程组 —— 非线性多方程没有通用精确解。
   */
  const matrix: number[][] = []
  const rhs: number[] = []
  for (const eq of equations) {
    const parts = eq.split('=')
    if (parts.length !== 2) {
      throw new CalcError('invalid_argument', '方程 "' + eq + '" 缺少等号', '每条都要 `左=右`。')
    }
    const residual = '(' + parts[0].trim() + ')-(' + parts[1].trim() + ')'
    const zero: Record<string, number> = {}
    for (const v of vars) zero[v] = 0
    const c0 = Number(engine.evaluate(residual, zero))
    const row: number[] = []
    for (const v of vars) {
      const scope: Record<string, number> = {}
      for (const vv of vars) scope[vv] = vv === v ? 1 : 0
      const c1 = Number(engine.evaluate(residual, scope))
      row.push(c1 - c0)
    }
    matrix.push(row)
    rhs.push(-c0)
  }

  /** 行列式判断。 */
  const determinant = Number(engine.evaluate('det(' + JSON.stringify(matrix) + ')'))
  if (Math.abs(determinant) < 1e-12) {
    const rank = Number(engine.evaluate('rank(' + JSON.stringify(matrix) + ')'))
    /** 增广矩阵：rank(A|b) > rank(A) 才是「矛盾无解」；两者相等才是「无穷多解」。 */
    const augmented = matrix.map((row, index) => [...row, rhs[index]])
    const rankAug = Number(engine.evaluate('rank(' + JSON.stringify(augmented) + ')'))
    if (rankAug > rank) {
      throw new CalcError(
        'no_solution',
        '方程组无解（系数矛盾：增广矩阵秩 ' + rankAug + ' > 系数矩阵秩 ' + rank + '）',
        '两个方程互相矛盾（如 x+y=3 与 x+y=5）；检查是否抄错。',
      )
    }
    throw new CalcError(
      'singular',
      '方程组解不唯一（系数矩阵奇异，有 ' + (vars.length - rank) + ' 个自由变量）',
      '补充独立方程，或把自由变量当参数给定。',
    )
  }

  const solution = engine.evaluate('lusolve(' + JSON.stringify(matrix) + ', ' + JSON.stringify(rhs) + ')')
  const arr = Array.isArray(solution)
    ? (solution as number[])
    : ((solution as { toArray?: () => number[] }).toArray?.() ?? [])

  const named = arr.map((v, i) => vars[i] + ' = ' + Number(Number(v).toFixed(10)))
  return {
    result: named.join('，'),
    value: arr.map((v) => Number(Number(v).toFixed(10))),
  }
}
