/**
 * 生物群落（biome）分类：温度 × 降水 × 海拔的判定表（自研，参照 Whittaker 图示）。
 *
 * ## 为什么自研
 *
 * 方案文档 §7.4 选型结论：生物群落分类没有可引的现成 JS 包，自研一张判定表
 * （几十行），不新增任何依赖。思路参照 Whittaker 图示：温度为主、降水为辅，
 * 高海拔单独切出高山群落。
 *
 * ## 口径声明
 *
 * 这是**分类**不是**模拟**：阈值是经验值，只用于把已有气候网格归入群落类型，
 * 不预测群落演化。生产力（NPP）给的是该群落类型的地球实测标定值，不是逐格模拟。
 *
 * @module dsh-math-calculator/features/deduction/biome
 */

/** 群落名（对外可读的中文名，同时作 biomeShare 的键）。 */
export type BiomeName =
  | '热带雨林' | '热带季雨林' | '热带草原' | '热带荒漠'
  | '亚热带常绿林' | '亚热带草原' | '亚热带荒漠'
  | '温带落叶林' | '温带草原' | '温带荒漠'
  | '寒温带针叶林' | '寒带苔原' | '寒带荒漠' | '极地冰原'
  | '高山草甸' | '高山荒漠'

/** 群落类型总数（16，验收要求 ≥12）。 */
export const BIOME_COUNT = 16

/** 各群落净初级生产力标定值（g C / m² / yr，地球实测 Whittaker 量级）。 */
export const BIOME_NPP: Record<BiomeName, number> = {
  热带雨林: 2200,
  热带季雨林: 1600,
  热带草原: 900,
  热带荒漠: 30,
  亚热带常绿林: 1400,
  亚热带草原: 700,
  亚热带荒漠: 40,
  温带落叶林: 1200,
  温带草原: 500,
  温带荒漠: 30,
  寒温带针叶林: 800,
  寒带苔原: 140,
  寒带荒漠: 20,
  极地冰原: 0,
  高山草甸: 300,
  高山荒漠: 20,
}

/** 高海拔切分阈值（m）。grid-climate 的海拔上限默认 2500，取 2000 让高山群落可出现。 */
const ALPINE_ELEVATION_M = 2000

/**
 * 按温度 × 降水 × 海拔判定生物群落。
 *
 * 判定顺序：先切高海拔（高山群落），再按温度带 × 降水带归入。
 *
 * @param tempC - 年均温（℃）
 * @param precipMm - 年降水（mm）
 * @param elevationM - 海拔（m）
 * @returns 群落名
 */
export function classifyBiome(tempC: number, precipMm: number, elevationM: number): BiomeName {
  // 高海拔优先：即使温度带落在温带，高海拔也归高山群落。
  if (elevationM >= ALPINE_ELEVATION_M) {
    return precipMm >= 400 ? '高山草甸' : '高山荒漠'
  }
  // 极地 / 寒带（温度主导，降水只分苔原与荒漠）。
  if (tempC < -5) return '极地冰原'
  if (tempC < 0) return precipMm >= 250 ? '寒带苔原' : '寒带荒漠'
  // 热带：温度 ≥ 24，降水分林/草原/荒漠。
  if (tempC >= 24) {
    if (precipMm >= 2000) return '热带雨林'
    if (precipMm >= 1500) return '热带季雨林'
    if (precipMm >= 1000) return '热带草原'
    return '热带荒漠'
  }
  // 亚热带：18–24。
  if (tempC >= 18) {
    if (precipMm >= 1500) return '亚热带常绿林'
    if (precipMm >= 800) return '亚热带草原'
    return '亚热带荒漠'
  }
  // 温带：10–18。
  if (tempC >= 10) {
    if (precipMm >= 1000) return '温带落叶林'
    if (precipMm >= 500) return '温带草原'
    return '温带荒漠'
  }
  // 寒温带：0–10，降水够则针叶林，否则荒漠。
  if (precipMm >= 500) return '寒温带针叶林'
  return '温带荒漠'
}

/**
 * 由群落名与面积算该群落的净初级生产量（kg C / yr）。
 *
 * @param biome - 群落名
 * @param areaKm2 - 该群落面积（km²）
 * @returns 净初级生产量（kg C / yr）
 */
export function biomeNppKgC(biome: BiomeName, areaKm2: number): number {
  const nppPerM2 = BIOME_NPP[biome] ?? 0
  // 1 km² = 1e6 m²；g C → kg C 除以 1000。
  return (areaKm2 * 1e6 * nppPerM2) / 1000
}

/** 全部群落名（按分类表顺序，供 help 与守护断言）。 */
export const ALL_BIOMES: BiomeName[] = [
  '热带雨林', '热带季雨林', '热带草原', '热带荒漠',
  '亚热带常绿林', '亚热带草原', '亚热带荒漠',
  '温带落叶林', '温带草原', '温带荒漠',
  '寒温带针叶林', '寒带苔原', '寒带荒漠', '极地冰原',
  '高山草甸', '高山荒漠',
]
