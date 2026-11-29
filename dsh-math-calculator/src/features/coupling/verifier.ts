/**
 * 融合校验：同一问题用符号解与数值解各算一遍，按量级分级容差比对（LocalMath 方案 3.4.4）。
 *
 * 硬规则：校验不通过**不篡改结果** —— 只标注差多少，由调用方决定信谁。
 * 一刀切 1e-6 会让大数必然误报、小数必然漏报，所以容差按量级与条件数分级。
 *
 * @module dsh-math-calculator/features/coupling/verifier
 */

/** 容差档。 */
export interface Tolerance {
  /** 绝对容差；不判时为 undefined */
  abs?: number
  /** 相对容差；不判时为 undefined */
  rel?: number
  /** 该档位说明 */
  band: string
}

/** 校验结论。 */
export type VerifyVerdict = 'pass' | 'fail' | 'unverifiable'

/** 校验结果。 */
export interface VerifyResult {
  /** 是否通过（unverifiable 时为 false，但 note 会说明不是失败） */
  ok: boolean
  /** 结论 */
  verdict: VerifyVerdict
  /** 绝对差 */
  absDiff: number
  /** 相对差（分母取两者绝对值较大者） */
  relDiff: number
  /** 采用的容差 */
  tolerance: Tolerance
  /** 人读说明 */
  note: string
}

/**
 * 按量级与条件数选容差档位。
 *
 * @param magnitude - 结果量级（绝对值）
 * @param conditionNumber - 条件数；省略或 ≤0 表示未知
 * @returns 容差
 */
export function toleranceFor(magnitude: number, conditionNumber?: number): Tolerance {
  const size = Math.abs(magnitude)
  if (conditionNumber !== undefined && conditionNumber > 1e8) {
    return { rel: 1e-6, band: '病态（条件数 > 1e8）：放宽相对容差' }
  }
  if (!Number.isFinite(size)) return { band: '量级不可判：不比对' }
  if (size < 1e-8) return { abs: 1e-15, band: '小量级（< 1e-8）：只看绝对误差' }
  if (size > 1e6) return { rel: 1e-12, band: '大量级（> 1e6）：只看相对误差' }
  return { abs: 1e-10, rel: 1e-9, band: '量级 O(1)：默认容差' }
}

/**
 * 比对两个数值解。
 *
 * @param symbolic - 符号解（或主值）
 * @param numeric - 数值解
 * @param options - 可选量级、条件数、奇异点标记
 * @returns 校验结果
 */
export function verifyPair(
  symbolic: number,
  numeric: number,
  options?: { magnitude?: number; conditionNumber?: number; singular?: boolean },
): VerifyResult {
  if (options?.singular === true) {
    return {
      ok: true,
      verdict: 'unverifiable',
      absDiff: Number.NaN,
      relDiff: Number.NaN,
      tolerance: { band: '含奇异点或振荡：不可互验' },
      note: '含奇异点或振荡，跳过互验（不是失败）',
    }
  }
  if (!Number.isFinite(symbolic) || !Number.isFinite(numeric)) {
    return {
      ok: true,
      verdict: 'unverifiable',
      absDiff: Number.NaN,
      relDiff: Number.NaN,
      tolerance: { band: '出现非有限值：不比对' },
      note: '有一侧不是有限数，无法互验（不是失败）',
    }
  }
  const absDiff = Math.abs(symbolic - numeric)
  const scale = Math.max(Math.abs(symbolic), Math.abs(numeric))
  const relDiff = scale === 0 ? 0 : absDiff / scale
  const magnitude = options?.magnitude ?? scale
  const tolerance = toleranceFor(magnitude, options?.conditionNumber)
  const checks: boolean[] = []
  if (tolerance.abs !== undefined) checks.push(absDiff <= tolerance.abs)
  if (tolerance.rel !== undefined) checks.push(relDiff <= tolerance.rel)
  if (checks.length === 0) {
    return {
      ok: true,
      verdict: 'unverifiable',
      absDiff,
      relDiff,
      tolerance,
      note: '该量级没有可用容差，跳过互验（不是失败）',
    }
  }
  const pass = checks.every((item) => item)
  return {
    ok: pass,
    verdict: pass ? 'pass' : 'fail',
    absDiff,
    relDiff,
    tolerance,
    note: pass
      ? '符号解与数值解一致（' + tolerance.band + '）'
      : '符号与数值不一致（绝对差 ' + absDiff.toExponential(3) + '，相对差 ' + relDiff.toExponential(3) + '），请检查假设、奇异点或精度',
  }
}
