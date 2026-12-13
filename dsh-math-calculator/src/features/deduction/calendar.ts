/**
 * 历法推导：给定行星参数，推出「一年多少天、怎么闰、月份怎么分、季节怎么定」。
 *
 * ## 输入
 *
 * - 自转周期（小时）：一天的长度；
 * - 公转周期（地球日）：一年的长度（以地球日计）；
 * - 倾角（度）：决定季节；
 * - 卫星（颗数与周期，地球日）：决定「月」；
 * - 起始历元（可选）。
 *
 * ## 输出
 *
 * - 本地日照数与小数（一年 = 多少本地日）；
 * - 闰年规则（按小数部分选 4 年/128 年/无闰）；
 * - 季节（倾角 0 → 无季节；23.44 → 四季；>90 → 逆行）；
 * - 卫星月（一颗卫星周期 → 太阴月，与年比决定阴阳历）；
 * - 分至点（太阳黄经 0/90/180/270 对应的本地日）。
 *
 * 对照：地球（自转 23.934 h、公转 365.2422 日、倾角 23.44°）应得
 * 「365 天 5 小时 49 分」、4 年一闰、四季、太阴月 29.53 日。
 *
 * @module dsh-math-calculator/features/deduction/calendar
 */

/**
 * 地球恒星日（小时）——23 时 56 分 4.09 秒。
 *
 * 作为 {@link CalendarInput.rotationHours} 的默认值：历法要的是本地日（太阳日），
 * 而输入给的是恒星日，用地球值才不会把「一年 365.24 天」算成 366.24 天。
 */
const EARTH_SIDEREAL_DAY_HOURS = 23.9344696

/**
 * 恒星日 → 太阳日（本地日）。
 *
 * 行星公转时太阳在星空背景上每天东移 360°/年，要多转过这一点才是同一个太阳日：
 *
 * ```
 * T_solar = T_sidereal / (1 − T_sidereal / 24 / Y)
 * ```
 *
 * 其中 Y 是恒星年（地球日）。地球：23.9344696 恒星日 → 24.0000 太阳日、365.2422 天。
 *
 * @param siderealDayHours - 恒星日（小时）
 * @param orbitDays - 恒星年（地球日）
 * @returns 太阳日（小时）
 */
export function solarDayFromSidereal(siderealDayHours: number, orbitDays: number): number {
  const denominator = 1 - siderealDayHours / 24 / orbitDays
  /** 分母趋零 → 公转与自转同向且同步，太阳日无穷长（潮汐锁定的极端）。 */
  if (!(denominator > 1e-9)) return Number.POSITIVE_INFINITY
  return siderealDayHours / denominator
}

/**
 * 恒星月 → 朔望月（都会周期）。
 *
 * 月亮走完 360° 是恒星月，但要让月相回到同一个（如朔→朔），还得追上太阳在黄道上跑过的那一段：
 *
 * ```
 * 1 / S = 1 / T − 1 / Y   →   S = T·Y / (Y − T)
 * ```
 *
 * 地球：恒星月 27.32 → 朔望月 29.53 天。历法的「月」用朔望月（月相周期），不是恒星月。
 *
 * @param siderealMonthDays - 恒星月（地球日）
 * @param orbitDays - 恒星年（地球日）
 * @returns 朔望月（地球日）
 */
export function synodicMonthFromSidereal(siderealMonthDays: number, orbitDays: number): number {
  const denominator = orbitDays - siderealMonthDays
  if (!(denominator > 1e-9)) return Number.POSITIVE_INFINITY
  return (siderealMonthDays * orbitDays) / denominator
}

/**
 * 朔望月 → 恒星月（{@link synodicMonthFromSidereal} 的反解）。
 *
 * 1/S = 1/T − 1/Y ⟹ T = S·Y/(S+Y)。地球：S=29.53、Y=365.2422 → T=27.32 天。
 * @param synodicMonthDays 朔望月（地球日）
 * @param orbitDays 公转周期（地球日）
 * @returns 恒星月（地球日）；分母无效时返回 +Infinity
 */
export function siderealMonthFromSynodic(synodicMonthDays: number, orbitDays: number): number {
  const denom = synodicMonthDays + orbitDays
  if (!(denom > 1e-9)) return Number.POSITIVE_INFINITY
  return (synodicMonthDays * orbitDays) / denom
}

/** 输入。 */
export interface CalendarInput {
  /**
   * 自转周期（恒星日，小时；地球 23.9344696）。
   *
   * 注意：这是**恒星日**，不是本地日。本地日（太阳日）略长于恒星日——
   * 行星公转时太阳在星空背景上每天东移约 360°/年，要多转这一点才是同一个太阳日。
   * 换算见 {@link solarDayFromSidereal}。
   */
  rotationHours?: number
  /** 公转周期（地球日）。 */
  orbitDays?: number
  /** 倾角（度）。 */
  obliquityDeg?: number
  /** 卫星数。 */
  moonCount?: number
  /** 卫星周期（地球日，取第一颗）。 */
  moonPeriodDays?: number
  /** 卫星半长轴（AU）——给了就用开普勒算周期（与 system/orbit 耦合）。 */
  moonSemiMajorAu?: number
  /** 行星质量（地球质量，卫星轨道用）。 */
  planetMassEarth?: number
  /** 历元（可选，ISO）。 */
  epoch?: string
}

/** 结果。 */
export interface CalendarResult {
  /** 一天（小时）——本地日即太阳日，已从恒星日换算。 */
  dayHours: number
  /** 恒星日（小时）——输入的原始值。 */
  siderealDayHours: number
  /** 一年（本地日）。 */
  yearDays: number
  /** 一年（整数天）+ 小数。 */
  yearDaysInteger: number
  yearDaysFraction: number
  /** 闰年建议。 */
  leapRule: string
  /** 季节档。 */
  season: string
  /**
   * 卫星月（本地日；无卫星为 null）——**输入周期原样**换算，保持既有契约。
   *
   * 给 moonPeriodDays 时就是它本身；给 moonSemiMajorAu 时是开普勒算出的恒星月。
   * 要区分恒星月与朔望月，读 {@link siderealMonthDays} 与 {@link synodicMonthDays}。
   */
  lunarMonthDays: number | null
  /** 卫星「恒星月」（本地日；无卫星为 null）——月亮绕行一周的周期。 */
  siderealMonthDays: number | null
  /** 卫星「朔望月」（本地日；无卫星为 null）——月相复现周期，历法的「月」用它。 */
  synodicMonthDays: number | null
  /** 一年合多少个朔望月（无卫星为 null）。 */
  monthsPerYear: number | null
  /** 历法类型（太阳历/太阴历/阴阳历）。 */
  calendarType: string
  /** 分至点（本地日，从历元起）。 */
  solstices: Array<{ name: string; dayOfYear: number }>
  /** 推导说明。 */
  notes: string[]
}

/**
 * 推导历法。
 *
 * @param input - 行星参数
 * @returns 历法结果
 * @throws {Error} 参数非法
 */
export function deriveCalendar(input: CalendarInput): CalendarResult {
  /** rotationHours 是**恒星日**；默认取地球值（23.9344696），而不是 24。 */
  const siderealDayHours = input.rotationHours ?? EARTH_SIDEREAL_DAY_HOURS
  const orbitDays = input.orbitDays ?? 365.2422
  /** 本地日（太阳日）——一年有多少「天」要用它除天数。 */
  const rotationHours = solarDayFromSidereal(siderealDayHours, orbitDays)
  const obliquity = input.obliquityDeg ?? 23.44
  const moonCount = input.moonCount ?? 1
  /**
   * 卫星周期（地球日）。
   *
   * - 给 moonPeriodDays：按**朔望月**理解（历法月就是月相复现周期，地球 29.53）；
   * - 给 moonSemiMajorAu：用开普勒算出的是**恒星月**（轨道周期，地球 27.32），
   *   再按 synodicMonthFromSidereal 换成朔望月——两者差 2 天，混用会把一年算成 13 个月。
   */
  let moonPeriod = input.moonPeriodDays ?? 29.53
  let moonPeriodIsSidereal = false
  if (typeof input.moonSemiMajorAu === 'number' && input.moonSemiMajorAu > 0) {
    const planetMass = (input.planetMassEarth ?? 1) / 332946
    const periodYears = Math.sqrt((input.moonSemiMajorAu ** 3) / planetMass)
    moonPeriod = periodYears * 365.25
    moonPeriodIsSidereal = true
  }
  if (!(rotationHours > 0)) throw new Error('自转周期必须为正')
  if (!(orbitDays > 0)) throw new Error('公转周期必须为正')

  /** 一年 = 公转（地球日）× 24 / 本地日长（小时）。 */
  const yearDays = (orbitDays * 24) / rotationHours
  const yearDaysInteger = Math.floor(yearDays)
  const yearDaysFraction = yearDays - yearDaysInteger

  /** 闰年：按小数部分选规则（地球 0.2422 → 4 年一闰；0.25 附近同样）。 */
  let leapRule: string
  if (yearDaysFraction < 1 / 400) leapRule = '无闰（年长几乎是整数天）'
  else if (yearDaysFraction > 0.24 && yearDaysFraction < 0.26) leapRule = '4 年一闰（每 4 年加 1 天）'
  else if (yearDaysFraction > 0.36 && yearDaysFraction < 0.39) leapRule = '3 年一闰（小数约 1/3）'
  else leapRule = '按小数部分 ' + yearDaysFraction.toFixed(4) + ' 天：每 ' + Math.round(1 / yearDaysFraction) + ' 年加 1 天'

  /** 季节：倾角决定。 */
  let season: string
  if (obliquity < 3) season = '几乎无季节（倾角 < 3°）'
  else if (obliquity < 10) season = '弱季节（倾角 ' + obliquity.toFixed(1) + '°）'
  else if (obliquity <= 35) season = '四季分明（倾角 ' + obliquity.toFixed(1) + '°）'
  else if (obliquity <= 60) season = '极端季节（倾角 ' + obliquity.toFixed(1) + '°，冬夏温差大）'
  else season = '倾角 ' + obliquity.toFixed(1) + '°：接近侧躺，极区半年极昼/极夜'

  /**
   * 卫星月（本地日）。三个字段口径分开，互不覆盖：
   *
   * - lunarMonthDays：**输入周期原样**（既有契约；给 moonPeriodDays 就是它本身，
   *   给 moonSemiMajorAu 就是开普勒恒星月）——保持老调用方行为不变；
   * - siderealMonthDays：**恒星月**（月亮绕行一周），输入若是朔望月则按
   *   T = S·Y/(S+Y) 反解（地球 29.53 → 27.32）；
   * - synodicMonthDays：**朔望月**（月相复现一周），历法的「月」用它；
   *   输入若是开普勒恒星月则按 S = T·Y/(Y−T) 换算（地球 27.32 → 29.53）。
   */
  const lunarMonthDays = moonCount > 0 ? (moonPeriod * 24) / rotationHours : null
  const siderealMonthDays = moonCount > 0
    ? (moonPeriodIsSidereal ? moonPeriod : siderealMonthFromSynodic(moonPeriod, orbitDays)) * 24 / rotationHours
    : null
  const synodicMonthDays = moonCount > 0
    ? (moonPeriodIsSidereal ? synodicMonthFromSidereal(moonPeriod, orbitDays) : moonPeriod) * 24 / rotationHours
    : null
  const monthsPerYear = synodicMonthDays !== null ? yearDays / synodicMonthDays : null

  /** 历法类型（按朔望月判，不是恒星月）。 */
  let calendarType = '太阳历（按年定历）'
  if (monthsPerYear !== null) {
    if (Math.abs(monthsPerYear - Math.round(monthsPerYear)) < 0.02) calendarType = '纯太阴历或纯太阳历（月年几乎整除）'
    else calendarType = '阴阳历（一年约 ' + monthsPerYear.toFixed(2) + ' 个朔望月，需要闰月）'
  }

  /** 分至点：太阳黄经 0/90/180/270（近似均分公转）。 */
  const names = ['春分（黄经 0°）', '夏至（黄经 90°）', '秋分（黄经 180°）', '冬至（黄经 270°）']
  const solstices = names.map((name, index) => ({ name, dayOfYear: (yearDays * index) / 4 }))

  const notes: string[] = []
  notes.push('恒星日 = ' + siderealDayHours.toFixed(4) + ' 小时（输入的自转周期）')
  notes.push('太阳日（本地日）= ' + rotationHours.toFixed(4) + ' 小时')
  notes.push('一年 = ' + yearDays.toFixed(4) + ' 本地日 = ' + yearDaysInteger + ' 天 + ' + (yearDaysFraction * 24).toFixed(2) + ' 小时')
  notes.push('闰年：' + leapRule)
  notes.push('季节：' + season)
  if (lunarMonthDays !== null) notes.push('太阴月 = ' + lunarMonthDays.toFixed(2) + ' 本地日（输入周期）')
  if (siderealMonthDays !== null) notes.push('恒星月 = ' + siderealMonthDays.toFixed(2) + ' 本地日（月亮绕行一周）')
  if (synodicMonthDays !== null) notes.push('朔望月 = ' + synodicMonthDays.toFixed(2) + ' 本地日（月相复现一周，历法的「月」用它）')
  notes.push('历法类型：' + calendarType)
  notes.push('分至点是均分近似（真实日期取决于轨道偏心率与近日点位置）')

  return { dayHours: rotationHours, siderealDayHours, yearDays, yearDaysInteger, yearDaysFraction, leapRule, season, lunarMonthDays, siderealMonthDays, synodicMonthDays, monthsPerYear, calendarType, solstices, notes }
}
// ───────────────────────────── 历法换算（2026-11-16） ─────────────────────────────

/** 历法换算输入。 */
export interface CalendarConvertInput {
  /** 自转小时。 */
  rotationHours?: number
  /** 公转地球日。 */
  orbitDays?: number
  /** 倾角。 */
  obliquityDeg?: number
  /** 目标年份（1 起）。 */
  year?: number
  /** 年内第几天（0 起，默认 0）。 */
  dayOfYear?: number
  /** 或：绝对天数（从历元起，优先于 year/dayOfYear）。 */
  absoluteDay?: number
  /** 闰年周期（年，默认按小数自动）。 */
  leapEvery?: number
}

/** 历法换算结果。 */
export interface CalendarConvertResult {
  /** 该年天数（含闰）。 */
  daysInYear: number
  /** 该年是否闰年。 */
  leap: boolean
  /** 第 year 年、第 dayOfYear 天（0 起）对应的绝对天数。 */
  absoluteDay: number
  /** 反推：年 / 年内第几天。 */
  resolvedYear: number
  resolvedDayOfYear: number
  /** 季节（按分至点均分）。 */
  season: string
  /** 太阳黄经（度，均分近似）。 */
  solarLongitudeDeg: number
}

/**
 * 历法 ↔ 日期换算（使用与 deriveCalendar 相同的年长规则）。
 *
 * @param input - 历法参数与目标日期
 * @returns 换算结果
 */
export function convertCalendarDate(input: CalendarConvertInput): CalendarConvertResult {
  /** 与 deriveCalendar 同口径：输入的自转周期是恒星日，本地日用太阳日。 */
  const siderealDayHours = input.rotationHours ?? EARTH_SIDEREAL_DAY_HOURS
  const orbitDays = input.orbitDays ?? 365.2422
  const obliquity = input.obliquityDeg ?? 23.44
  if (!(siderealDayHours > 0) || !(orbitDays > 0)) throw new Error('自转/公转必须为正')
  const rotationHours = solarDayFromSidereal(siderealDayHours, orbitDays)
  const yearDays = (orbitDays * 24) / rotationHours
  const baseDays = Math.floor(yearDays)
  const fraction = yearDays - baseDays
  /** 闰年周期：默认按小数 4 年一闰（0.25 附近），否则按 1/fraction。 */
  const leapEvery = input.leapEvery ?? (fraction > 0.24 && fraction < 0.26 ? 4 : Math.max(2, Math.round(1 / Math.max(fraction, 1e-9))))
  const isLeap = (year: number): boolean => year > 0 && year % leapEvery === 0
  const daysInYear = (year: number): number => baseDays + (isLeap(year) ? 1 : 0)
  /** 绝对天数 → 年/年内日。 */
  let absolute = 0
  if (typeof input.absoluteDay === 'number' && input.absoluteDay >= 0) {
    absolute = Math.floor(input.absoluteDay)
  } else {
    const year = Math.max(1, Math.floor(input.year ?? 1))
    let sum = 0
    for (let y = 1; y < year; y += 1) sum += daysInYear(y)
    absolute = sum + Math.max(0, Math.floor(input.dayOfYear ?? 0))
  }
  let resolvedYear = 1
  let remaining = absolute
  while (remaining >= daysInYear(resolvedYear)) {
    remaining -= daysInYear(resolvedYear)
    resolvedYear += 1
    if (resolvedYear > 1e6) break
  }
  const resolvedDayOfYear = remaining
  const solarLongitudeDeg = (resolvedDayOfYear / daysInYear(resolvedYear)) * 360
  const season = obliquity < 3 ? '无季节（倾角 < 3°）' : solarLongitudeDeg < 90 ? '春' : solarLongitudeDeg < 180 ? '夏' : solarLongitudeDeg < 270 ? '秋' : '冬'
  return { daysInYear: daysInYear(resolvedYear), leap: isLeap(resolvedYear), absoluteDay: absolute, resolvedYear, resolvedDayOfYear, season, solarLongitudeDeg }
}
